/**
 * Pure functions over a list of pad hits: tempo, grid phase, timing offsets, swing,
 * dynamics and phrase repetition. Times are in ms.
 *
 * These are measurements, not advice: `grooveReport` hands the numbers to whoever is
 * connected (an agent over MCP, or a human at the terminal) to interpret.
 */
import type { PadHit } from "../device/client";
import { renderGrid } from "../formats/grid";
import { padLabel } from "../formats/pads";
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

/** A pad needs this many hits for its average timing to count in full. */
const ENOUGH_HITS = 4;

/**
 * The pad whose timing differs most from the rest of the kit (>= 12 ms). Pads with enough hits count the
 * same in "the rest": weighted by hits, busy hats that rush make a kick that drags a little look worst.
 */
export function padOutlier(t: TimingStats): { pad: number; diffMs: number } | null {
  let best: { pad: number; diffMs: number } | null = null;
  for (const p of t.perPad) {
    const others = t.perPad.filter((o) => o.pad !== p.pad);
    const weight = (o: { n: number }) => Math.min(o.n, ENOUGH_HITS);
    const n = others.reduce((a, o) => a + weight(o), 0);
    if (p.n < ENOUGH_HITS || n < ENOUGH_HITS) continue;
    const diffMs = p.meanOffsetMs - others.reduce((a, o) => a + o.meanOffsetMs * weight(o), 0) / n;
    if (Math.abs(diffMs) >= 12 && (!best || Math.abs(diffMs) > Math.abs(best.diffMs))) best = { pad: p.pad, diffMs };
  }
  return best;
}

export type TempoSource = "clock" | "playback" | "given" | "estimate";

/** A beat grid the hits can be timed against: MIDI clock from its start, or something this server played. */
export interface Reference { bpm: number; startMs: number; against: "MIDI clock" | "the click" | "the demo" }

/** What timing offsets are measured against. */
export type Against = Reference["against"] | "your own average";

/** Said with timing that has no reference, so offsets aren't read as early or late. */
export const OWN_AVERAGE_NOTE = "Offsets compare pads with each other. Without a click, demo or MIDI clock, this can't tell if the whole take was early or late.";

export interface GrooveReport {
  hits: number;
  spanSeconds: number;
  tempo: { bpm: number; source: TempoSource } | null;
  /**
   * Offsets are against a 16th grid (swing-aware); negative = ahead of the grid. Without a reference
   * (MIDI clock, or a click or demo this server played) the grid is fitted to the playing, so they
   * compare parts with each other, not with a click, and meanOffsetMs is left out.
   */
  timing: {
    against: Against;
    meanOffsetMs?: number;
    note?: string;
    spreadMs: number;
    swingPercent: number | null;
    perPad: Array<{ pad: string; name: string; hits: number; meanOffsetMs: number }>;
    /** The pad that sits furthest from the others (a flam between parts), if any is >= 12 ms off. */
    outlier: { pad: string; name: string; diffMs: number } | null;
  } | null;
  dynamics: {
    meanVelocity: number;
    spread: number;
    allSameVelocity: boolean;
    perPad: Array<{ pad: string; name: string; meanVelocity: number; spread: number }>;
  } | null;
  /** The most recent hits repeat one phrase back to back. */
  repetition: { phraseLength: number; repeats: number } | null;
  padsUsed: Array<{ pad: string; name: string; hits: number }>;
  /** Quantised transcription (16th grid), or null if the tempo is unknown. */
  grid: string | null;
  inputSources: string[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;

/**
 * Measure a window of hits. Tempo comes from `reference` (a known grid), else `clockBpm` (MIDI
 * clock running, start unknown), else `bpm`, else an estimate from the hits themselves.
 */
export function grooveReport(hits: PadHit[], opts: { padNames?: string[]; bpm?: number; clockBpm?: number; reference?: Reference } = {}): GrooveReport {
  const names = opts.padNames ?? [];
  const nm = (pad: number) => names[pad]?.trim() ?? "";
  const ref = opts.reference;
  let tempo: GrooveReport["tempo"] = null;
  if (ref) tempo = { bpm: r1(ref.bpm), source: ref.against === "MIDI clock" ? "clock" : "playback" };
  else if (opts.clockBpm) tempo = { bpm: r1(opts.clockBpm), source: "clock" };
  else if (opts.bpm) tempo = { bpm: opts.bpm, source: "given" };
  else {
    const est = estimateBpm(hits.map((h) => h.t));
    if (est && est.confidence > 0.5) tempo = { bpm: est.bpm, source: "estimate" };
  }
  // Timed against the reference's exact tempo, not the rounded one shown.
  const t = tempo ? timing(hits, ref?.bpm ?? tempo.bpm, ref?.startMs) : null;
  const d = dynamics(hits);
  const rep = repetition(hits.slice(-160).map((h) => h.pad));
  const counts = new Map<number, number>();
  for (const h of hits) counts.set(h.pad, (counts.get(h.pad) ?? 0) + 1);
  const out = t ? padOutlier(t) : null;
  let grid: string | null = null;
  if (t && hits.length >= 6) {
    grid = renderGrid(transcribe(hits, t.bpm, t.phase, 0, ref?.startMs ?? hits[0]!.t), Object.fromEntries(names.map((n, i) => [i, n])));
  }
  return {
    hits: hits.length,
    spanSeconds: hits.length ? r1((hits.at(-1)!.t - hits[0]!.t) / 1000) : 0,
    tempo,
    timing: t && {
      against: ref?.against ?? "your own average",
      ...(ref ? { meanOffsetMs: r1(t.meanOffsetMs) } : { note: OWN_AVERAGE_NOTE }),
      spreadMs: r1(t.jitterMs),
      swingPercent: t.swingPercent,
      perPad: t.perPad.map((p) => ({ pad: padLabel(p.pad), name: nm(p.pad), hits: p.n, meanOffsetMs: r1(p.meanOffsetMs) })),
      outlier: out && { pad: padLabel(out.pad), name: nm(out.pad), diffMs: r1(out.diffMs) },
    },
    dynamics: d && {
      meanVelocity: r1(d.mean),
      spread: r1(d.spread),
      allSameVelocity: d.allSame,
      perPad: d.perPad.map((p) => ({ pad: padLabel(p.pad), name: nm(p.pad), meanVelocity: r1(p.mean), spread: r1(p.spread) })),
    },
    repetition: rep && { phraseLength: rep.length, repeats: rep.repeats },
    padsUsed: [...counts].sort((a, b) => b[1] - a[1]).map(([pad, n]) => ({ pad: padLabel(pad), name: nm(pad), hits: n })),
    grid,
    inputSources: [...new Set(hits.map((h) => h.source))],
  };
}
