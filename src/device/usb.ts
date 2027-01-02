/**
 * The 404's ports on macOS and Windows, which don't have them as files like Linux does (port.ts). A small program opens
 * them (native/usb.h says how it works), and here they're pipes to it. When this process is gone, so is that one.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { messageOf } from "../errors";
import { beside } from "../self";
import type { Port } from "./port";

/** SP404_AGENT_USB is another program to use, on any system: how the Windows one is tried on Linux. */
const helper = () => process.env.SP404_AGENT_USB || beside("404-agent-usb");
/** Whether ports go through the helper here. */
export const viaHelper = process.platform !== "linux" || !!process.env.SP404_AGENT_USB;

/** `audio` is something to record, `speaker` something to play through. */
export interface UsbPort { kind: "serial" | "midi" | "audio" | "speaker"; path: string; ids: string; product: string }

export function parseList(text: string): UsbPort[] {
  return text.split("\n").map((l) => l.replace(/\r$/, "").split("\t")).filter((c) => c.length === 4).map(([kind, path, ids, product]) => ({ kind: kind as UsbPort["kind"], path: path!, ids: ids!, product: product! }));
}

/** The latest list from a helper that keeps looking, for whoever asks every few seconds. */
let watching: { ports: UsbPort[] } | null = null;

/** What's plugged in now. */
export function usbPorts(): UsbPort[] {
  if (watching) return watching.ports;
  // No `timeout` here: the helper gives up by itself (LIST_SECONDS in usb.h). On Windows, Bun counts it from an earlier
  // spawnSync, so in a program that has run for a while it would be over at once.
  const r = spawnSync(helper(), ["list"], { encoding: "utf8", windowsHide: true });
  if (r.error) throw missing(r.error);
  if (r.status !== 0) throw new Error(`can't see what's plugged in: ${r.stderr.trim() || `404-agent-usb ended (${r.status ?? r.signal})`}`);
  return parseList(r.stdout);
}

/** The same, from now on without starting a program for each look: that would hold up what's playing. */
export function keepLooking(): UsbPort[] {
  const ports = usbPorts();
  if (!watching) {
    const mine = (watching = { ports });
    const p = Bun.spawn([helper(), "watch"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
    p.unref();
    void (async () => {
      const text = new TextDecoder();
      let got = "";
      for await (const b of p.stdout) {
        got += text.decode(b, { stream: true });
        for (let end; (end = got.search(/^\.\r?\n/m)) >= 0; got = got.slice(got.indexOf("\n", end) + 1)) mine.ports = parseList(got.slice(0, end));
      }
    })().catch(() => {}).finally(() => { if (watching === mine) watching = null; });
  }
  return ports;
}

function missing(e: Error): Error {
  if (existsSync(helper())) return e;
  return new Error(`${helper()} is missing. ${process.env.SP404_AGENT_USB ? "" : "Install 404-agent again, or in a copy of the source run: bun scripts/build.ts --usb"}`.trim());
}

/**
 * Is there something at a path given with --port or --midi? For Windows' device names, like a pipe from an emulator, the
 * only way to know is to open it, so they count as there.
 */
export const pathThere = (path: string) => (process.platform === "win32" && path.startsWith("\\\\") ? true : existsSync(path));

/** The helper's exit codes, as the errors Linux gives for the same. */
const CODES: Record<number, string> = { 2: "EBUSY", 3: "EACCES", 4: "ENOENT" };

const failed = async (p: { exited: Promise<number>; stderr: ReadableStream<Uint8Array> }): Promise<Error> => {
  const [said, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  return Object.assign(new Error(said.trim().split(/\r?\n/).at(-1) || `404-agent-usb ended (${code})`), { code: CODES[code] });
};

const OPEN = new TextEncoder().encode("open\n");

/** Open a serial or MIDI port. Fails with the reason, and a `code` like node:fs would give. */
export async function openHelped(kind: "serial" | "midi", path: string): Promise<Port> {
  let p;
  try {
    p = Bun.spawn([helper(), kind, path], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  } catch (e) {
    throw missing(e as Error);
  }
  const reader = p.stdout.getReader(), listeners: Array<(b: Uint8Array) => void> = [];
  let first = new Uint8Array(0);
  while (first.length < OPEN.length) {
    const { done, value } = await reader.read();
    if (done) throw await failed(p);
    first = new Uint8Array(Buffer.concat([first, value]));
  }

  let open = true, lost: string | undefined, onLost: ((why: string) => void) | undefined;
  const lose = (why: string) => {
    if (!open || lost !== undefined) return;
    lost = why;
    onLost?.(why);
  };
  const hear = (b: Uint8Array) => { for (const l of listeners) l(b); };
  void (async () => {
    if (first.length > OPEN.length) hear(first.slice(OPEN.length));
    while (true) {
      const { done, value } = await reader.read();
      if (done || !open) break;
      hear(new Uint8Array(value));
    }
    // Said at once: what a plugged-out unit was asked shouldn't wait for the helper to end.
    lose("the port closed");
  })().catch((e) => lose(messageOf(e)));

  return {
    write: (bytes) => {
      if (!open) throw new Error("the port is closed");
      if (lost !== undefined) throw new Error(lost);
      // The cable can come out right now, and the helper with it. That shows here, or only once this has returned.
      try {
        // Written after this returns, so the caller may use its buffer again.
        for (const sent of [p.stdin.write(bytes.slice()), p.stdin.flush()]) Promise.resolve(sent).catch((e) => lose(messageOf(e)));
      } catch (e) {
        lose(messageOf(e));
        throw e;
      }
    },
    onData: (cb) => { listeners.push(cb); },
    onLost: (cb) => { onLost = cb; if (lost !== undefined) cb(lost); },
    close: async () => {
      if (!open) return;
      open = false;
      try { await p.stdin.end(); } catch {}
      // It lets go of the port and ends. A port that hangs is let go of the hard way.
      const stuck = setTimeout(() => p.kill("SIGKILL"), 3000);
      await p.exited;
      clearTimeout(stuck);
    },
  };
}

/** Record a sound input, as a WAV. */
export async function recordHelped(name: string, seconds: number): Promise<Uint8Array> {
  const p = Bun.spawn([helper(), "record", name, String(seconds)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  // Long enough for the person to say yes the first time macOS asks them.
  const stuck = setTimeout(() => p.kill("SIGKILL"), (seconds + 75) * 1000);
  try {
    const wav = new Uint8Array(await new Response(p.stdout).arrayBuffer());
    if ((await p.exited) !== 0) throw await failed(p);
    return wav;
  } finally {
    clearTimeout(stuck);
    try { await p.stdin.end(); } catch {}
  }
}

/** Play `size` bytes of 48 kHz 16-bit stereo through a sound output, no faster than it plays. Abort to stop at once. */
export async function playHelped(name: string, pieces: Iterator<Uint8Array>, size: number, signal: AbortSignal): Promise<void> {
  let p;
  try {
    p = Bun.spawn([helper(), "play", name, String(size)], { stdin: "pipe", stdout: "ignore", stderr: "pipe", windowsHide: true });
  } catch (e) {
    throw missing(e as Error);
  }
  const stop = () => p.kill("SIGKILL");
  signal.addEventListener("abort", stop);
  if (signal.aborted) stop();
  // A helper that ends early breaks the pipe. Why it did is in its exit code.
  const feed = (async () => {
    for (let n = pieces.next(); !n.done && p.exitCode === null; n = pieces.next()) { p.stdin.write(n.value); await p.stdin.flush(); }
  })().catch(() => {});
  try {
    if ((await p.exited) !== 0 && !signal.aborted) throw await failed(p);
  } finally {
    signal.removeEventListener("abort", stop);
    // Not before it's done: the helper stops when its stdin closes.
    try { await p.stdin.end(); } catch {}
    await feed;
  }
}
