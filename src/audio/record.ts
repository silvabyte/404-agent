/**
 * Hearing the unit: over USB the 404 is also a sound card, and sends its main output to the computer. ALSA records it. If
 * another program has the card, like PipeWire, that's asked for it instead. On macOS and Windows the USB helper records it.
 */
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { recordHelped, usbPorts, viaHelper } from "../device/usb";
import { messageOf, Problem } from "../errors";
import { parseWav, RATE, type Pcm } from "./pcm";

export type RecordUnit = (seconds: number) => Effect.Effect<Pcm, Problem>;

/** The 404's number in a /proc/asound/cards listing. */
export function cardIn(listing: string): number | null {
  const m = /^\s*(\d+)\s+\[[^\]]*\]:.*(?:SP-?404)/im.exec(listing);
  return m ? Number(m[1]) : null;
}

const output = Effect.fnUntraced(function* (cmd: string[], timeoutMs: number): Effect.fn.Return<Uint8Array, Problem> {
  const [out, err, code] = yield* Effect.acquireUseRelease(
    Effect.try({ try: () => Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" }), catch: (e) => new Problem({ message: `${cmd[0]}: ${messageOf(e)}` }) }),
    (p) => Effect.tryPromise({ try: () => Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]), catch: (e) => new Problem({ message: `${cmd[0]}: ${messageOf(e)}` }) }),
    (p) => Effect.sync(() => p.kill("SIGKILL")),
  ).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(new Problem({ message: `${cmd[0]} didn't finish` })) }));
  if (code !== 0) return yield* new Problem({ message: `${cmd[0]}: ${err.trim().split("\n").at(-1) ?? `exit ${code}`}` });
  return new Uint8Array(out);
});

const read = (wav: Uint8Array) => Effect.try({ try: () => parseWav(wav), catch: (e) => new Problem({ message: `can't read the recording: ${messageOf(e)}` }) });

export const recordUnit: RecordUnit = (seconds) => (viaHelper ? recordByName(seconds) : recordAlsa(seconds));

const recordByName: RecordUnit = (seconds) => Effect.gen(function* () {
  const name = (yield* Effect.try({ try: usbPorts, catch: (e) => new Problem({ message: messageOf(e) }) })).find((p) => p.kind === "audio" && /SP-?404/i.test(p.path))?.path;
  if (!name) return yield* new Problem({ message: "the 404 doesn't show up as a sound input on this computer, so it can't be heard from here" });
  return yield* read(yield* Effect.tryPromise({ try: () => recordHelped(name, Math.ceil(seconds)), catch: (e) => new Problem({ message: `can't record the 404: ${messageOf(e)}` }) }));
});

const recordAlsa: RecordUnit = (seconds) => Effect.gen(function* () {
  const card = yield* Effect.try({ try: () => cardIn(readFileSync("/proc/asound/cards", "utf8")), catch: () => new Problem({ message: "this computer has no ALSA sound cards" }) });
  if (card === null) return yield* new Problem({ message: "the 404 doesn't show up as a sound card on this computer (see /proc/asound/cards), so it can't be heard from here" });
  const wait = seconds * 1000 + 5000, whole = Math.ceil(seconds);
  const direct = output(["arecord", "-q", "-D", `plughw:${card},0`, "-f", "S16_LE", "-r", String(RATE), "-c", "2", "-d", String(whole), "-t", "wav"], wait);
  const shared = Effect.gen(function* () {
    const sources = new TextDecoder().decode(yield* output(["pactl", "list", "short", "sources"], 5000)).split("\n").map((l) => l.split("\t")[1] ?? "");
    const source = sources.find((s) => /^alsa_input.*sp-?_?404/i.test(s));
    if (!source) return yield* new Problem({ message: "PipeWire doesn't list the 404 as an input" });
    return yield* output(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "pulse", "-i", source, "-t", String(whole), "-ar", String(RATE), "-ac", "2", "-c:a", "pcm_s16le", "-f", "wav", "-"], wait);
  });
  const wav = yield* direct.pipe(Effect.catch((a) => shared.pipe(Effect.mapError((b) => new Problem({ message: `can't record the 404: ${a.message}; ${b.message}` })))));
  return yield* read(wav);
});
