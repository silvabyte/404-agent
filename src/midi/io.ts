/**
 * MIDI ports without native dependencies: Linux ALSA rawmidi character devices
 * (/dev/snd/midiC<card>D<dev>). The unit's class-compliant USB MIDI shows up as one.
 */
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { Data, Effect, type Scope } from "effect";
import { messageOf } from "../errors";

export interface MidiPort {
  name: string;
  onMessage(cb: (bytes: Uint8Array) => void): void;
  /** Throws if the port is gone. */
  send(bytes: Uint8Array): void;
  /** Called if the port goes away on its own. */
  onLost?(cb: (why: string) => void): void;
  close(): Promise<void>;
}

export interface FoundMidi { path: string; card: number; name: string }

/** List rawmidi devices with their ALSA card names. */
export function listRawMidi(procCards = "/proc/asound/cards", devSnd = "/dev/snd"): FoundMidi[] {
  if (!existsSync(devSnd)) return [];
  const names = new Map<number, string>();
  if (existsSync(procCards)) {
    for (const line of readFileSync(procCards, "utf8").split("\n")) {
      const m = /^\s*(\d+)\s+\[([^\]]*)\]:\s*(.*)$/.exec(line);
      if (m) names.set(Number(m[1]), `${m[2]!.trim()} ${m[3]!.trim()}`);
    }
  }
  return readdirSync(devSnd)
    .map((f) => /^midiC(\d+)D(\d+)$/.exec(f))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ path: `${devSnd}/${m[0]}`, card: Number(m[1]), name: names.get(Number(m[1])) ?? "unknown" }));
}

/** The unit's port, or a DM-404 bridged through snd-virmidi, matched by card name. */
export function findSp404Midi(): FoundMidi | undefined {
  const all = listRawMidi();
  return all.find((d) => /SP-?404/i.test(d.name)) ?? all.find((d) => /DM-404/i.test(d.name));
}

/** Keeps the original error, so midiOpenHint can read its code. */
export class MidiOpenError extends Data.TaggedError("MidiOpenError")<{ readonly message: string; readonly cause: unknown }> {}

/** Open a raw MIDI device, and close it with the scope. */
export const openRawMidi = (path: string): Effect.Effect<MidiPort, MidiOpenError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({ try: () => rawMidi(path), catch: (cause) => new MidiOpenError({ message: messageOf(cause), cause }) }),
    (port) => Effect.promise(() => port.close()),
  );

function rawMidi(path: string): MidiPort {
  const fd = openSync(path, "r+");
  const listeners: Array<(b: Uint8Array) => void> = [];
  let lost: ((why: string) => void) | undefined;
  const stream = createReadStream("", { fd, autoClose: false, highWaterMark: 256 });
  stream.on("data", (c) => {
    const b = typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c);
    for (const l of listeners) l(b);
  });
  stream.on("error", (e) => lost?.(e.message));
  stream.on("end", () => lost?.("the port closed"));
  return {
    name: path,
    onMessage: (cb) => { listeners.push(cb); },
    onLost: (cb) => { lost = cb; },
    send: (b) => { writeSync(fd, b); },
    close: async () => { lost = undefined; stream.destroy(); try { closeSync(fd); } catch {} },
  };
}

/** What to do when opening the rawmidi device fails. */
export function midiOpenHint(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  if (code === "EACCES")
    return "run `sudo usermod -aG audio $USER`, then log in again";
  if (code === "EBUSY")
    return "another program has the MIDI port open (a DAW, amidi, a2jmidid). Close it and retry";
  return "check `amidi -l` lists the SP-404MKII";
}
