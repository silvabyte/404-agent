/**
 * Playing sound through the unit: over USB the 404 is also a sound card, and mixes what the computer sends it into its
 * output. That's its input side, so the unit's EXT SOURCE has to be on (live/session.ts turns it on). On Linux PipeWire or
 * PulseAudio plays it if there is one, else ALSA does. On macOS and Windows the USB helper does.
 */
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { playHelped, usbPorts, viaHelper } from "../device/usb";
import { messageOf, Problem } from "../errors";
import { RATE, type Pcm } from "./pcm";
import { cardIn } from "./record";

/** A sound a few times in a row, after some silence. Never made in one piece: an hour of it doesn't fit in memory. */
export interface Loop { sound: Pcm; times: number; silenceMs: number }

/** Plays to the end. Interrupt it to stop. */
export type PlaySound = (loop: Loop) => Effect.Effect<void, Problem>;

/** From handing over the sound to hearing it, on Linux with PipeWire. A click is played that much later to go with it. */
export const PLAY_LEAD_MS = 35;
const LATENCY_MS = 60;

const silence = (l: Loop) => Math.round((l.silenceMs * l.sound.rate) / 1000) * l.sound.channels;
/** How many samples there are in all. */
export const loopLength = (l: Loop) => silence(l) + l.times * l.sound.samples.length;
/** One of them. */
export function loopSample(l: Loop, i: number): number {
  const at = i - silence(l);
  return at < 0 || i >= loopLength(l) ? 0 : l.sound.samples[at % l.sound.samples.length]!;
}

const PIECE = 16384;
/** All of it, a piece at a time. */
export function* loopPieces(l: Loop): Generator<Int16Array> {
  for (let left = silence(l); left > 0; left -= PIECE) yield new Int16Array(Math.min(left, PIECE));
  for (let k = 0; k < l.times; k++) for (let o = 0; o < l.sound.samples.length; o += PIECE) yield l.sound.samples.slice(o, o + PIECE);
}

/** The 404 in `pactl list sinks`, and how much louder to play so that its volume there makes no difference. */
export function sinkIn(listing: string): { name: string; gain: number; muted: boolean } | null {
  for (const sink of listing.split(/^Sink #/m)) {
    const name = /^\s*Name:\s*(alsa_output\S*sp-?_?404\S*)/im.exec(sink)?.[1];
    if (!name) continue;
    const db = /^\s*Volume:.*?\/\s*(-?[\d.]+|-inf)\s*dB/im.exec(sink)?.[1];
    return { name, gain: db === undefined || db === "-inf" ? 1 : 10 ** (-Number(db) / 20), muted: db === "-inf" || /^\s*Mute:\s*yes/im.test(sink) };
  }
  return null;
}

const env = { ...process.env, LC_ALL: "C" };

/** Run a player that takes its sound on stdin, no faster than it plays. */
const through = (cmd: string[], pieces: Iterator<Uint8Array>) => Effect.acquireUseRelease(
  Effect.try({
    try: () => Bun.spawn(cmd, {
      stdin: new ReadableStream<Uint8Array>({ pull(c) { const { done, value } = pieces.next(); if (done) c.close(); else c.enqueue(value); } }, { highWaterMark: 1 }),
      stdout: "ignore", stderr: "pipe", env,
    }),
    catch: (e) => new Problem({ message: `${cmd[0]}: ${messageOf(e)}` }),
  }),
  (p) => Effect.tryPromise({ try: () => Promise.all([new Response(p.stderr).text(), p.exited]), catch: (e) => new Problem({ message: `${cmd[0]}: ${messageOf(e)}` }) }).pipe(
    Effect.flatMap(([err, code]) => (code === 0 ? Effect.void : Effect.fail(new Problem({ message: `${cmd[0]}: ${err.trim().split("\n").at(-1) || `exit ${code}`}` })))),
  ),
  (p) => Effect.sync(() => p.kill("SIGKILL")),
);

function* bytes(l: Loop): Generator<Uint8Array> { for (const s of loopPieces(l)) yield new Uint8Array(s.buffer, s.byteOffset, s.byteLength); }
function* louder(l: Loop, gain: number): Generator<Uint8Array> { for (const s of loopPieces(l)) yield new Uint8Array(Float32Array.from(s, (v) => (v / 32768) * gain).buffer); }

const sinks = Effect.tryPromise({
  try: async () => {
    const p = Bun.spawn(["pactl", "list", "sinks"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env });
    return await new Response(p.stdout).text();
  },
  catch: () => new Problem({ message: "no pactl" }),
}).pipe(Effect.timeoutOrElse({ duration: 5000, orElse: () => Effect.succeed("") }), Effect.orElseSucceed(() => ""));

const CANT = "so a pattern with pitches can't be played through it";

/** Find a way to play through the 404. Fails if there's none, before anything is played. */
export const unitPlayer: Effect.Effect<PlaySound, Problem> = Effect.suspend(() => (viaHelper ? playerByName : playerOnLinux));

const playerByName: Effect.Effect<PlaySound, Problem> = Effect.gen(function* () {
  const name = (yield* Effect.try({ try: usbPorts, catch: (e) => new Problem({ message: messageOf(e) }) })).find((p) => p.kind === "speaker" && /SP-?404/i.test(p.path))?.path;
  if (!name) return yield* new Problem({ message: `the 404 doesn't show up as a sound output on this computer, ${CANT}` });
  return (l) => l.sound.rate !== RATE || l.sound.channels !== 2
    ? Effect.fail(new Problem({ message: `the unit rendered ${l.sound.channels} channels at ${l.sound.rate} Hz, not 2 at ${RATE}` }))
    : Effect.tryPromise({ try: (signal) => playHelped(name, bytes(l), loopLength(l) * 2, signal), catch: (e) => new Problem({ message: `can't play through the 404: ${messageOf(e)}` }) });
});

const playerOnLinux: Effect.Effect<PlaySound, Problem> = Effect.gen(function* () {
  const sink = sinkIn(yield* sinks);
  if (sink?.muted) return yield* new Problem({ message: `the 404 is muted in this computer's sound settings, ${CANT}. Unmute it there` });
  const shape = ({ sound }: Loop) => [`--rate=${sound.rate}`, `--channels=${sound.channels}`];
  if (sink) return (l) => through(["pacat", "--playback", "--raw", `--device=${sink.name}`, "--format=float32le", ...shape(l), `--latency-msec=${LATENCY_MS}`, "--client-name=404-agent"], louder(l, sink.gain));
  const card = yield* Effect.try({ try: () => cardIn(readFileSync("/proc/asound/cards", "utf8")), catch: () => new Problem({ message: "this computer has no ALSA sound cards" }) });
  if (card === null) return yield* new Problem({ message: `the 404 doesn't show up as a sound card on this computer (see /proc/asound/cards), ${CANT}` });
  return (l) => through(["aplay", "-q", "-D", `plughw:${card},0`, "-t", "raw", "--format=S16_LE", ...shape(l), "-"], bytes(l));
});
