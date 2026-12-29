/** Play a pattern on the unit over MIDI (pad notes on the bank channels), in real time. */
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

/** Resolves when the pattern has played `loops` times, or soon after `signal` aborts (sounding notes are released). */
export async function audition(port: MidiPort, p: Pattern, bpm: number, loops = 2, map?: MidiMapOptions, signal?: AbortSignal, click: ClickOptions = {}): Promise<void> {
  const msPerTick = 60000 / bpm / PPQ;
  const { endTick, beatsPerBar } = info(p);
  const countIn = click.clickPad === undefined ? 0 : Math.max(0, click.countIn ?? 0);
  const { countInMs } = auditionLength(p, bpm, loops, countIn);
  type Ev = { at: number; bytes: Uint8Array; on?: string };
  const evs: Ev[] = [];
  const note = (pad: number, at: number, velocity: number, gateMs: number) => {
    const [ch, n] = padToNote(pad, map);
    evs.push({ at, bytes: noteOn(ch, n, velocity), on: `${ch}:${n}` });
    evs.push({ at: at + gateMs, bytes: noteOff(ch, n) });
  };
  if (!click.muted) {
    for (let l = 0; l < loops; l++) {
      for (const n of notes(p)) note(n.pad, countInMs + (l * endTick + n.tick) * msPerTick, n.velocity, Math.max(10, Math.min(n.gate * msPerTick, 400)));
    }
  }
  if (click.clickPad !== undefined) {
    const beatMs = PPQ * msPerTick;
    const beats = countIn * beatsPerBar + (click.click ? Math.round((loops * endTick) / PPQ) : 0);
    for (let b = 0; b < beats; b++) note(click.clickPad, b * beatMs, b % beatsPerBar === 0 ? CLICK_ACCENT : CLICK, Math.min(60, beatMs / 2));
  }
  evs.sort((a, b) => a.at - b.at);
  const sounding = new Map<string, Uint8Array>();
  const t0 = performance.now();
  click.onStart?.(Date.now() + countInMs);
  const end = auditionLength(p, bpm, loops, countIn).totalMs;
  for (const e of evs) {
    if (!(await until(t0 + e.at, signal))) break;
    port.send(e.bytes);
    if (e.on) sounding.set(e.on, e.bytes);
    else sounding.delete(`${(e.bytes[0]! & 0x0f) + 1}:${e.bytes[1]}`);
  }
  for (const k of sounding.keys()) {
    const [ch, n] = k.split(":").map(Number) as [number, number];
    port.send(noteOff(ch, n));
  }
  // A muted take (or a pattern ending in rests) still lasts its full length.
  await until(t0 + end, signal);
}

/** Sleep until performance.now() reaches `at`. False if aborted first. */
async function until(at: number, signal?: AbortSignal): Promise<boolean> {
  while (!signal?.aborted) {
    const wait = at - performance.now();
    if (wait <= 1) return true;
    await Bun.sleep(Math.min(wait, 50));
  }
  return false;
}
