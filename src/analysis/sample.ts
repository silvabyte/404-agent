/**
 * Measurements of one sample: level, silence, transients (onsets), a tempo guess for loops,
 * and chop points. Pure functions over PCM; frames are 48 kHz sample frames.
 */
import { frames as pcmFrames, type Pcm } from "../audio/pcm";
import { gridFit, sixteenthMs } from "./groove";

const HOP = 256;
const WIN = 512;

/** Mono mix in -1..1. */
export function mono(p: Pcm): Float32Array {
  const n = pcmFrames(p);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < p.channels; c++) s += p.samples[i * p.channels + c]!;
    out[i] = s / p.channels / 32768;
  }
  return out;
}

/**
 * How loud it is where it's loudest: each frame's highest level in any channel, and the mean power of the loudest channel.
 * A mono mix reads a sound panned to one side 6 dB low, and two channels that cancel as silence.
 */
export function levels(p: Pcm): { peaks: Float32Array; peak: number; power: number } {
  const n = pcmFrames(p), peaks = new Float32Array(n), sums = new Float64Array(p.channels);
  let peak = 0;
  for (let i = 0; i < n; i++) for (let c = 0; c < p.channels; c++) {
    const v = p.samples[i * p.channels + c]! / 32768, a = Math.abs(v);
    sums[c]! += v * v;
    if (a > peaks[i]!) peaks[i] = a;
    if (a > peak) peak = a;
  }
  return { peaks, peak, power: n ? Math.max(...sums) / n : 0 };
}

/** Power to dB, rounded, with silence at -120 (JSON has no -Infinity). */
const db = (x: number) => Math.max(-120, x > 0 ? Math.round(10 * Math.log10(x) * 10) / 10 : -120);

export interface Onset {
  frame: number;
  /** How far the energy jumped, in dB. */
  riseDb: number;
  /** Peak level in the 50 ms after the attack, dBFS: how loud the hit is. */
  peakDb: number;
}

/**
 * Transients: frames where the short-term energy jumps by at least `riseDb` over the previous
 * ~16 ms. Each onset is moved back to just before the attack, so a chop there keeps the whole hit.
 */
export function detectOnsets(p: Pcm, opts: { riseDb?: number; minGapMs?: number; floorDb?: number } = {}): Onset[] {
  const x = mono(p);
  const riseDb = opts.riseDb ?? 6;
  const minGap = Math.round(((opts.minGapMs ?? 60) / 1000) * p.rate);
  const nFrames = Math.max(0, Math.floor((x.length - WIN) / HOP) + 1);
  const e = new Float64Array(nFrames);
  let maxE = 0;
  for (let k = 0; k < nFrames; k++) {
    let s = 0;
    const o = k * HOP;
    for (let i = 0; i < WIN; i++) s += x[o + i]! * x[o + i]!;
    e[k] = s / WIN;
    if (e[k]! > maxE) maxE = e[k]!;
  }
  if (maxE === 0) return [];
  const floor = maxE * 10 ** ((opts.floorDb ?? -45) / 10);
  const rise = new Float64Array(nFrames);
  for (let k = 0; k < nFrames; k++) {
    const prev = k === 0 ? 0 : (e[k - 1]! + (e[k - 2] ?? e[k - 1]!) + (e[k - 3] ?? e[k - 1]!)) / 3;
    rise[k] = e[k]! < floor ? 0 : 10 * Math.log10((e[k]! + 1e-12) / (prev + floor * 0.01 + 1e-12));
  }
  const out: Onset[] = [];
  for (let k = 0; k < nFrames; k++) {
    if (rise[k]! < riseDb) continue;
    // Keep the strongest rise among neighbours (an attack spans a couple of hops).
    if ((rise[k - 1] ?? 0) > rise[k]! || (rise[k + 1] ?? 0) > rise[k]! || (rise[k + 2] ?? 0) > rise[k]!) continue;
    const frame = attackStart(x, k * HOP);
    const hit: Onset = { frame, riseDb: Math.round(rise[k]! * 10) / 10, peakDb: peakAfter(x, frame, Math.round(p.rate * 0.05)) };
    const last = out.at(-1);
    if (last && frame - last.frame < minGap) {
      if (hit.peakDb > last.peakDb) out[out.length - 1] = hit;
      continue;
    }
    out.push(hit);
  }
  return out;
}

function peakAfter(x: Float32Array, from: number, len: number): number {
  let peak = 0;
  for (let i = from; i < Math.min(x.length, from + len); i++) peak = Math.max(peak, Math.abs(x[i]!));
  return db(peak * peak);
}

/** The first sample in [from - HOP, from + WIN) over 10% of that span's peak, less 1 ms of pre-roll. */
function attackStart(x: Float32Array, from: number): number {
  const a = Math.max(0, from - HOP), b = Math.min(x.length, from + WIN);
  let peak = 0;
  for (let i = a; i < b; i++) peak = Math.max(peak, Math.abs(x[i]!));
  for (let i = a; i < b; i++) if (Math.abs(x[i]!) >= peak * 0.1) return Math.max(0, i - 48);
  return from;
}

/** Equal slices of [start, end): the frame each slice starts at. */
export function equalChops(start: number, end: number, slices: number): number[] {
  return Array.from({ length: slices }, (_, i) => start + Math.round(((end - start) * i) / slices));
}

/**
 * Slice starts at transients: each cut snaps to the loudest transient near its equal division
 * (within half a slice, losing 6 dB per slice of distance), so the slices stay spread out even
 * when every hit is equally loud. The first slice always starts at `start`. A cut with no
 * transient nearby stays on its equal division (`filled`).
 */
export function transientChops(onsets: Onset[], start: number, end: number, slices: number, minGapFrames = 2400): { points: number[]; filled: number } {
  const len = (end - start) / slices;
  const picked: number[] = [start];
  let filled = 0;
  for (let i = 1; i < slices; i++) {
    const target = start + Math.round(len * i);
    const prev = picked.at(-1)!;
    const gap = Math.min(minGapFrames, len / 2);
    let best: { frame: number; score: number } | null = null;
    for (const o of onsets) {
      const d = Math.abs(o.frame - target);
      if (d > len / 2 || o.frame - prev < gap || end - o.frame < gap) continue;
      const score = o.peakDb - 6 * (d / len);
      if (!best || score > best.score) best = { frame: o.frame, score };
    }
    if (best) picked.push(best.frame);
    else { picked.push(Math.max(target, prev + 1)); filled++; }
  }
  return { points: picked, filled };
}

export interface TempoGuess { bpm: number; beats: number | null; confidence: number; from: "loop-length" | "transients" }

/**
 * A tempo guess for a loop. First try "the loop is a whole number of beats" (1-64 beats at
 * 60-200 BPM) and keep the candidate whose 16th grid, anchored at the loop start, best fits the
 * transients; otherwise fit a free 16th grid to the transients (70-160 BPM).
 */
export function guessTempo(onsets: Onset[], lengthFrames: number, rate = 48000): TempoGuess | null {
  const times = onsets.map((o) => (o.frame / rate) * 1000);
  if (times.length < 4) return null;
  const seconds = lengthFrames / rate;
  let best: TempoGuess | null = null;
  for (let beats = 1; beats <= 64; beats *= 2) {
    for (const mult of [1, 1.5, 3]) {
      const b = beats * mult;
      if (!Number.isInteger(b)) continue;
      const bpm = (b * 60) / seconds;
      if (bpm < 60 || bpm > 200) continue;
      const p = sixteenthMs(bpm);
      // Fixed phase: the loop starts on a beat.
      let c = 0;
      for (const t of times) c += Math.cos((2 * Math.PI * (t % p)) / p);
      const r = c / times.length;
      // On ties, prefer 4/4-style loops (a power-of-two number of beats), then tempos near 100.
      const score = r - (mult === 1 ? 0 : 0.05) - Math.abs(bpm - 100) / 2000;
      if (!best || score > best.confidence) best = { bpm: Math.round(bpm * 100) / 100, beats: b, confidence: score, from: "loop-length" };
    }
  }
  if (best && best.confidence >= 0.6) return { ...best, confidence: Math.round(Math.min(1, best.confidence) * 100) / 100 };
  let free: TempoGuess | null = null;
  for (let bpm = 70; bpm <= 160; bpm += 0.25) {
    const { r } = gridFit(times, sixteenthMs(bpm));
    if (!free || r > free.confidence) free = { bpm, beats: null, confidence: r, from: "transients" };
  }
  return free && free.confidence >= 0.6 ? { ...free, confidence: Math.round(free.confidence * 100) / 100 } : null;
}

export interface SampleReport {
  seconds: number;
  frames: number;
  channels: number;
  peakDb: number;
  rmsDb: number;
  /** Frames of near-silence (< -50 dBFS) before the sound starts and after it ends. */
  silence: { leadingFrames: number; trailingFrames: number };
  transients: number;
  /** The first 32 onsets, in order. */
  onsets: Array<{ frame: number; ms: number; peakDb: number }>;
  tempo: TempoGuess | null;
}

export function analyzeSample(p: Pcm): SampleReport {
  const { peaks, peak, power } = levels(p);
  const n = peaks.length;
  const gate = 10 ** (-50 / 20);
  let lead = 0;
  while (lead < n && peaks[lead]! < gate) lead++;
  let trail = 0;
  while (trail < n - lead && peaks[n - 1 - trail]! < gate) trail++;
  const onsets = detectOnsets(p);
  return {
    seconds: Math.round((n / p.rate) * 1000) / 1000,
    frames: n,
    channels: p.channels,
    peakDb: db(peak * peak),
    rmsDb: db(power),
    silence: { leadingFrames: lead, trailingFrames: trail },
    transients: onsets.length,
    onsets: onsets.slice(0, 32).map((o) => ({ frame: o.frame, ms: Math.round((o.frame / p.rate) * 10000) / 10, peakDb: o.peakDb })),
    tempo: guessTempo(onsets, n, p.rate),
  };
}
