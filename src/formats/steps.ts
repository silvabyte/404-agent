/**
 * A plain step notation for patterns, used across the MCP boundary so an agent reads and
 * writes patterns in the same shape: 16th-note steps, pad labels (A1..J16), velocities.
 */
import { padLabel, parsePadLabel } from "./pads";
import { buildPattern, info, notes, pitchByte, PITCH_RANGE, PPQ, semitonesOf, type Pattern } from "./pattern";

export interface StepNote {
  /** 16th-note step from 0. */
  step: number;
  /** Pad label like A1 or C13. */
  pad: string;
  /** 1-127. */
  velocity?: number;
  /** Gate length in 16th steps (default 1). */
  lengthSteps?: number;
  /** Semitones from the pad's own pitch, -12 to 12. */
  pitch?: number;
}

/** A note for buildPattern, with its pitch in semitones. */
interface Placed { tick: number; pad: number; velocity: number; gate: number; semitones?: number }

/** Notes with their pitch bytes. A pad that plays any pitches plays all its notes that way, together only if they overlap. */
export function withPitches(ns: Placed[]): Array<Omit<Placed, "semitones"> & { pitch: number }> {
  const pitched = new Set(ns.filter((n) => n.semitones !== undefined).map((n) => n.pad));
  const chords = new Set([...pitched].filter((pad) => {
    const own = ns.filter((n) => n.pad === pad).sort((a, b) => a.tick - b.tick);
    return own.some((n, i) => i > 0 && n.tick < own[i - 1]!.tick + own[i - 1]!.gate);
  }));
  return ns.map(({ semitones, ...n }) => ({ ...n, pitch: pitched.has(n.pad) ? pitchByte(semitones ?? 0, !chords.has(n.pad)) : 0 }));
}

/** Ticks in a 16th. */
export const STEP = PPQ / 4;

/** A step note for buildPattern, or null if its pad or step doesn't exist in a pattern of `steps`. */
export function stepNote(n: StepNote, steps: number): Placed | null {
  let pad: number;
  try { pad = parsePadLabel(n.pad); } catch { return null; }
  if (!Number.isInteger(n.step) || n.step < 0 || n.step >= steps) return null;
  if (n.pitch !== undefined && !(Number.isInteger(n.pitch) && Math.abs(n.pitch) <= PITCH_RANGE)) throw new Error(`${padLabel(pad)}: a pitch is -${PITCH_RANGE} to ${PITCH_RANGE} semitones, not ${n.pitch}`);
  return { tick: n.step * STEP, pad, velocity: n.velocity ?? 110, gate: Math.max(1, n.lengthSteps ?? 1) * STEP, ...(n.pitch === undefined ? {} : { semitones: n.pitch }) };
}

/** Build a pattern from step notes. Bad pad labels and out-of-range steps are dropped and counted. */
export function stepsToPattern(input: StepNote[], bars: number): { pattern: Pattern; dropped: number } {
  if (!Number.isInteger(bars) || bars < 1 || bars > 64) throw new RangeError(`bars must be 1-64, got ${bars}`);
  const ns = input.flatMap((n) => stepNote(n, bars * 16) ?? []);
  return { pattern: buildPattern(withPitches(ns), bars), dropped: input.length - ns.length };
}

/** The inverse: a pattern as step notes (ticks rounded to the nearest 16th; `offGrid` counts the ones that moved). */
export function patternToSteps(p: Pattern): { bars: number; beatsPerBar: number; notes: StepNote[]; offGrid: number } {
  const { bars, beatsPerBar } = info(p);
  let offGrid = 0;
  const out = notes(p).map((n) => {
    if (n.tick % STEP !== 0) offGrid++;
    const pitch = semitonesOf(n.pitch);
    return { step: Math.round(n.tick / STEP), pad: padLabel(n.pad), velocity: n.velocity, lengthSteps: Math.max(1, Math.round(n.gate / STEP)), ...(pitch === null ? {} : { pitch }) };
  });
  return { bars, beatsPerBar, notes: out, offGrid };
}
