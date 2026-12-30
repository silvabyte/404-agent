/** Play a pattern on the unit over MIDI (pad notes on the bank channels), in real time. */
import { Effect } from "effect";
import { attempt, type UnitError } from "../errors";
import { info, notes, PPQ, type Pattern } from "../formats/pattern";
import { padToNote, type MidiMapOptions } from "./map";
import { noteOff, noteOn } from "./parse";
import type { MidiPort } from "./io";

export interface ClickOptions {
  /** Pad to click with, on every beat. Needed for countIn and click. */
  clickPad?: number;
  /** Bars of click before the pattern starts. */
  countIn?: number;
  /** Also click through the pattern. */
  click?: boolean;
  /** Leave the pattern's own notes out (the person plays them). */
  muted?: boolean;
  /** Called with the wall-clock time (ms epoch) of the pattern's first step, once playback starts. */
  onStart?: (stepZeroMs: number) => void;
}

const CLICK_ACCENT = 127, CLICK = 80;

/** ms from the start of playback to the pattern's first step, and to the end. */
export function auditionLength(p: Pattern, bpm: number, loops: number, countIn = 0): { countInMs: number; totalMs: number } {
  const { endTick, beatsPerBar } = info(p);
  const msPerTick = 60000 / bpm / PPQ;
  const countInMs = countIn * beatsPerBar * PPQ * msPerTick;
  return { countInMs, totalMs: countInMs + loops * endTick * msPerTick };
}

/** Finishes when the pattern has played `loops` times. Interrupt it to stop early: sounding notes are released either way. */
export const audition = Effect.fnUntraced(function* (port: MidiPort, p: Pattern, bpm: number, loops = 2, map?: MidiMapOptions, click: ClickOptions = {}): Effect.fn.Return<void, UnitError> {
  const { countInMs, totalMs, events } = yield* attempt(() => score(p, bpm, loops, map, click));
  const sounding = new Set<string>();
  const t0 = performance.now();
  click.onStart?.(Date.now() + countInMs);
  const play = Effect.gen(function* () {
    for (const e of events) {
      yield* until(t0 + e.at);
      yield* attempt(() => port.send(e.on ? noteOn(...e.note, e.velocity) : noteOff(...e.note)));
      const key = e.note.join(":");
      if (e.on) sounding.add(key);
      else sounding.delete(key);
    }
  });
  const release = Effect.ignore(attempt(() => {
    for (const k of sounding) port.send(noteOff(...(k.split(":").map(Number) as [number, number])));
  }));
  yield* play.pipe(Effect.ensuring(release));
  // A muted take (or a pattern ending in rests) still lasts its full length.
  yield* until(t0 + totalMs);
});

type NoteEvent = { at: number; note: [channel: number, note: number]; on: boolean; velocity: number };

/** Every note to send, in order, with its time in ms from the start. */
function score(p: Pattern, bpm: number, loops: number, map: MidiMapOptions | undefined, click: ClickOptions) {
  const msPerTick = 60000 / bpm / PPQ;
  const { endTick, beatsPerBar } = info(p);
  const countIn = click.clickPad === undefined ? 0 : Math.max(0, click.countIn ?? 0);
  const { countInMs, totalMs } = auditionLength(p, bpm, loops, countIn);
  const events: NoteEvent[] = [];
  const add = (pad: number, at: number, velocity: number, gateMs: number) => {
    const note = padToNote(pad, map);
    events.push({ at, note, on: true, velocity }, { at: at + gateMs, note, on: false, velocity: 0 });
  };
  if (!click.muted) {
    for (let l = 0; l < loops; l++) {
      for (const n of notes(p)) add(n.pad, countInMs + (l * endTick + n.tick) * msPerTick, n.velocity, Math.max(10, Math.min(n.gate * msPerTick, 400)));
    }
  }
  if (click.clickPad !== undefined) {
    const beatMs = PPQ * msPerTick;
    const beats = countIn * beatsPerBar + (click.click ? Math.round((loops * endTick) / PPQ) : 0);
    for (let b = 0; b < beats; b++) add(click.clickPad, b * beatMs, b % beatsPerBar === 0 ? CLICK_ACCENT : CLICK, Math.min(60, beatMs / 2));
  }
  events.sort((a, b) => a.at - b.at);
  return { countInMs, totalMs, events };
}

/** Sleep until performance.now() reaches `at`. */
const until = (at: number): Effect.Effect<void> =>
  Effect.suspend(() => {
    const wait = at - performance.now();
    return wait <= 1 ? Effect.void : Effect.andThen(Effect.sleep(wait), until(at));
  });
