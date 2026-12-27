/**
 * Pure functions over a list of pad hits: tempo, grid phase, timing offsets, swing,
 * dynamics and phrase repetition. Times are in ms.
 */
import type { PadHit } from "../device/client";
import { buildPattern, PPQ, type Pattern } from "../formats/pattern";

const TAU = Math.PI * 2;

/** Phase (ms, within one period) of a grid that best fits the hits, and how well it fits (R in 0..1). */
export function gridFit(times: number[], periodMs: number): { phase: number; r: number } {
  if (times.length === 0) return { phase: 0, r: 0 };
  let c = 0, s = 0;
  for (const t of times) {
    const a = (TAU * (t % periodMs)) / periodMs;
    c += Math.cos(a);
    s += Math.sin(a);
  }
  const r = Math.hypot(c, s) / times.length;
  let phase = (Math.atan2(s, c) / TAU) * periodMs;
  if (phase < 0) phase += periodMs;
  return { phase, r };
}

/** Signed offset of t from the nearest grid line, in [-P/2, P/2). Negative = early. */
export function offsetFromGrid(t: number, phase: number, periodMs: number): number {
  let d = (t - phase) % periodMs;
  if (d < 0) d += periodMs;
  return d >= periodMs / 2 ? d - periodMs : d;
}

export const sixteenthMs = (bpm: number) => 60000 / bpm / 4;

/**
 * Estimate tempo from hit times by finding the 16th-note grid (70-160 BPM) the hits fit best.
 * Ties (a beat played only on 8ths fits both X and X/2) go to the tempo nearer 92.
 */
export function estimateBpm(times: number[]): { bpm: number; confidence: number } | null {
  if (times.length < 8) return null;
  const t0 = times[0]!;
  const rel = times.map((t) => t - t0);
  let best = { bpm: 0, r: -1 };
  const candidates: Array<{ bpm: number; r: number }> = [];
  for (let bpm = 70; bpm <= 160; bpm += 0.25) {
    const { r } = gridFit(rel, sixteenthMs(bpm));
    candidates.push({ bpm, r });
    if (r > best.r) best = { bpm, r };
  }
  const near = candidates.filter((c) => c.r >= best.r - 0.02);
  const pick = near.reduce((a, b) => (Math.abs(b.bpm - 92) < Math.abs(a.bpm - 92) ? b : a));
  return { bpm: Math.round(pick.bpm * 4) / 4, confidence: pick.r };
}

export interface TimingStats {
  bpm: number;
  phase: number;
  meanOffsetMs: number;
  jitterMs: number;
  perPad: Array<{ pad: number; n: number; meanOffsetMs: number }>;
  /** 50 = straight, ~66 = triplet swing (MPC-style percent), null if not enough off-beats. */
  swingPercent: number | null;
}

/** Signed circular difference a - b on a unit circle, in [-0.5, 0.5). */
function circ(a: number, b: number): number {
  let d = (a - b) % 1;
  if (d < -0.5) d += 1;
  if (d >= 0.5) d -= 1;
  return d;
}

/**
 * Timing against a (possibly swung) 16th grid. Hits are split into on-beat 8ths and off-beat
 * 16ths using a straight grid; the grid phase is then refitted from the on-beats only (swing
 * never moves them), and swing is the off-beats' median position within the 8th. That way
 * deliberate swing is not mistaken for dragging, and loose playing is not excused as swing.
 */
export function timing(hits: PadHit[], bpm: number, phaseHint?: number): TimingStats | null {
  if (hits.length < 6) return null;
  const p16 = sixteenthMs(bpm);
  const p8 = p16 * 2;
  const t0 = hits[0]!.t;
  const rel = hits.map((h) => h.t - t0);
  const frac = (t: number, ph: number) => ((((t - ph) % p8) + p8) % p8) / p8;
  let ph: number;
  if (phaseHint !== undefined) {
    ph = phaseHint - t0;
  } else {
    // Straight 16th fit, then pick which of its two 16th positions is the 8th downbeat.
    const base = gridFit(rel, p16).phase;
    const onCount = (p: number) => rel.filter((t) => { const f = frac(t, p); return f < 0.25 || f >= 0.75; }).length;
    ph = onCount(base) >= onCount(base + p16) ? base : base + p16;
    const on = rel.filter((t) => { const f = frac(t, ph); return f < 0.25 || f >= 0.75; });
    if (on.length >= 3) ph = gridFit(on.map((t) => t - ph), p8).phase + ph;
  }
  const fr = rel.map((t) => frac(t, ph));
  const offIdx = fr.map((f, i) => (f >= 0.25 && f < 0.75 ? i : -1)).filter((i) => i >= 0);
  let sw = 0.5;
  if (offIdx.length >= 4 && offIdx.length >= hits.length * 0.1) {
    const sorted = offIdx.map((i) => fr[i]!).sort((a, b) => a - b);
    const m = sorted.length >> 1;
    const med = sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2;
    sw = med < 0.53 ? 0.5 : Math.min(0.75, med);
  }
  const offBeats = offIdx.length;
  const offSet = new Set(offIdx);
  const offs = fr.map((f, i) => (offSet.has(i) ? circ(f, sw) : circ(f, 0)) * p8);
  const mean = avg(offs);
  const jitter = Math.sqrt(avg(offs.map((o) => (o - mean) ** 2)));
  const byPad = new Map<number, number[]>();
  hits.forEach((h, i) => byPad.set(h.pad, [...(byPad.get(h.pad) ?? []), offs[i]!]));
  return {
    bpm,
    phase: t0 + (((ph % p8) + p8) % p8),
    meanOffsetMs: mean,
    jitterMs: jitter,
    perPad: [...byPad].map(([pad, o]) => ({ pad, n: o.length, meanOffsetMs: avg(o) })).sort((a, b) => b.n - a.n),
    swingPercent: offBeats >= 4 && offBeats >= hits.length * 0.1 ? Math.round(sw * 100) : null,
  };
}

export interface Dynamics {
  n: number;
  mean: number;
  spread: number;
  allSame: boolean;
  perPad: Array<{ pad: number; mean: number; spread: number; n: number }>;
}

export function dynamics(hits: PadHit[]): Dynamics | null {
  const v = hits.filter((h) => h.velocity !== null);
  if (v.length < 6) return null;
  const vals = v.map((h) => h.velocity!);
  const by = new Map<number, number[]>();
  for (const h of v) by.set(h.pad, [...(by.get(h.pad) ?? []), h.velocity!]);
  return {
    n: v.length,
    mean: avg(vals),
    spread: std(vals),
    allSame: vals.every((x) => x === vals[0]),
    perPad: [...by].map(([pad, xs]) => ({ pad, mean: avg(xs), spread: std(xs), n: xs.length })),
  };
}

/** If the most recent hits repeat one phrase back to back, its length and repeat count. */
export function repetition(pads: number[]): { length: number; repeats: number } | null {
  let best: { length: number; repeats: number } | null = null;
  for (let k = 2; k <= 16; k++) {
    let repeats = 1;
    while ((repeats + 1) * k <= pads.length) {
      const a = pads.slice(pads.length - (repeats + 1) * k, pads.length - repeats * k);
      const b = pads.slice(pads.length - k);
      if (a.every((x, i) => x === b[i])) repeats++;
      else break;
    }
    if (repeats >= 3 && (!best || repeats * k > best.repeats * best.length)) best = { length: k, repeats };
  }
  return best;
}

/**
 * Quantise hits onto a 16th grid as a pattern (what you just played, ready to save or
 * audition). Without MIDI start the downbeat is unknown, so bars are counted from `anchorMs`
 * (the session's first hit: people usually start on the one).
 */
export function transcribe(hits: PadHit[], bpm: number, phaseMs: number, bars = 0, anchorMs?: number): Pattern {
  const p16 = sixteenthMs(bpm);
  const steps = hits.map((h) => Math.round((h.t - phaseMs) / p16));
  const first = Math.min(...steps);
  const anchor = Math.round(((anchorMs ?? hits[0]!.t) - phaseMs) / p16);
  const firstBar = anchor + Math.floor((first - anchor) / 16) * 16;
  const span = Math.max(...steps) - firstBar + 1;
  const nBars = bars || Math.min(16, [1, 2, 4, 8, 16].find((b) => b * 16 >= span) ?? 16);
  const notes = hits
    .map((h, i) => ({ tick: (steps[i]! - firstBar) * (PPQ / 4), pad: h.pad, velocity: h.velocity ?? 110 }))
    .filter((n) => n.tick < nBars * 4 * PPQ);
  return buildPattern(notes, nBars);
}

function avg(xs: number[]) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
function std(xs: number[]) { const m = avg(xs); return Math.sqrt(avg(xs.map((x) => (x - m) ** 2))); }
