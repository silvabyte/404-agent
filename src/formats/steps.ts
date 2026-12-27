/**
 * A plain step notation for patterns, used across the MCP boundary so an agent reads and
 * writes patterns in the same shape: 16th-note steps, pad labels (A1..J16), velocities.
 */
import { padLabel, parsePadLabel } from "./pads";
import { buildPattern, info, notes, PPQ, type Pattern } from "./pattern";

export interface StepNote {
  /** 16th-note step from 0. */
  step: number;
  /** Pad label like A1 or C13. */
  pad: string;
  /** 1-127. */
  velocity?: number;
  /** Gate length in 16th steps (default 1). */
  lengthSteps?: number;
}

const STEP = PPQ / 4;

/** Build a pattern from step notes. Bad pad labels and out-of-range steps are dropped and counted. */
export function stepsToPattern(input: StepNote[], bars: number): { pattern: Pattern; dropped: number } {
  if (!Number.isInteger(bars) || bars < 1 || bars > 64) throw new RangeError(`bars must be 1-64, got ${bars}`);
  let dropped = 0;
  const ns = [];
  for (const n of input) {
    let pad: number;
    try { pad = parsePadLabel(n.pad); } catch { dropped++; continue; }
    if (!Number.isInteger(n.step) || n.step < 0 || n.step >= bars * 16) { dropped++; continue; }
    ns.push({ tick: n.step * STEP, pad, velocity: n.velocity ?? 110, gate: Math.max(1, n.lengthSteps ?? 1) * STEP });
  }
  return { pattern: buildPattern(ns, bars), dropped };
}

/** The inverse: a pattern as step notes (ticks rounded to the nearest 16th; `offGrid` counts the ones that moved). */
export function patternToSteps(p: Pattern): { bars: number; beatsPerBar: number; notes: StepNote[]; offGrid: number } {
  const { bars, beatsPerBar } = info(p);
  let offGrid = 0;
  const out = notes(p).map((n) => {
    if (n.tick % STEP !== 0) offGrid++;
    return { step: Math.round(n.tick / STEP), pad: padLabel(n.pad), velocity: n.velocity, lengthSteps: Math.max(1, Math.round(n.gate / STEP)) };
  });
  return { bars, beatsPerBar, notes: out, offGrid };
}
