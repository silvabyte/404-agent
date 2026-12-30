/** What a recording of the unit has in it: how loud, when sounds start, and which notes they are. */
import type { Pcm } from "../audio/pcm";
import { hzNote, noteName } from "../formats/notes";
import { detectOnsets, mono } from "./sample";

/** The pitch of a stretch of sound, in Hz, or null if it has none (noise, silence). By its best repeat (normalised autocorrelation). */
export function pitchOf(x: Float32Array, rate: number, lowest = 30, highest = 2000): number | null {
  const longest = Math.floor(rate / lowest), shortest = Math.floor(rate / highest), n = Math.min(x.length - longest, Math.floor(rate / 8));
  if (n < rate / 100) return null;
  const similar = (lag: number) => {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < n; i += 2) { const a = x[i]!, b = x[i + lag]!; ab += a * b; aa += a * a; bb += b * b; }
    return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
  };
  const r = Array.from({ length: longest - shortest }, (_, i) => similar(i + shortest));
  const best = Math.max(...r);
  if (best < 0.85) return null;
  // The first peak that's nearly as good: twice the period fits just as well.
  const i = r.findIndex((v, k) => k > 0 && v > best * 0.96 && v >= r[k - 1]! && v >= (r[k + 1] ?? -1));
  if (i < 1) return null;
  const [a, b, c] = [r[i - 1]!, r[i]!, r[i + 1] ?? r[i]!], bend = a - 2 * b + c;
  return rate / (shortest + i + (bend ? (a - c) / (2 * bend) : 0));
}

export interface Heard { silent: boolean; peakDb: number; rmsDb: number; sounds: Array<{ atMs: number; peakDb: number; note?: string; hz?: number }> }

const db = (x: number) => (x > 0 ? Math.max(-120, Math.round(200 * Math.log10(x)) / 10) : -120);

export function heard(p: Pcm): Heard {
  const x = mono(p);
  let peak = 0, sum = 0;
  for (const v of x) { peak = Math.max(peak, Math.abs(v)); sum += v * v; }
  // Below this it's the converters' own noise.
  const silent = peak < 10 ** (-60 / 20);
  return {
    silent, peakDb: db(peak), rmsDb: db(Math.sqrt(sum / Math.max(1, x.length))),
    sounds: silent ? [] : detectOnsets(p).slice(0, 64).map((o) => {
      // Past the attack, where a drum's click or an FM strike would mislead it.
      const hz = pitchOf(x.subarray(o.frame + Math.round(p.rate * 0.03)), p.rate);
      return { atMs: Math.round((o.frame / p.rate) * 1000), peakDb: o.peakDb, ...(hz ? { note: noteName(hzNote(hz)), hz: Math.round(hz * 10) / 10 } : {}) };
    }),
  };
}
