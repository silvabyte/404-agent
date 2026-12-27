/**
 * A tiny offline synth so a connected agent can make sounds without any other tools:
 * layers of oscillators or noise, each with a pitch sweep, an attack/decay envelope and an
 * optional one-pole filter, summed and soft-clipped. Output is 48 kHz 16-bit.
 */
import { RATE, type Pcm } from "./pcm";

export type Wave = "sine" | "triangle" | "square" | "saw" | "noise";

export interface Layer {
  wave: Wave;
  /** Start frequency in Hz (ignored for noise unless a filter is set). */
  freq?: number;
  /** End frequency in Hz; the sweep is exponential over `sweepMs`. */
  freqEnd?: number;
  sweepMs?: number;
  /** Linear gain, default 1. */
  gain?: number;
  attackMs?: number;
  /** Exponential decay time constant in ms (time to fall to ~37%); omit to sustain. */
  decayMs?: number;
  /** Start offset in ms. */
  delayMs?: number;
  /** One-pole filter. */
  lowpassHz?: number;
  highpassHz?: number;
}

export interface SynthSpec {
  seconds: number;
  layers: Layer[];
  /** Drive into the soft clipper, default 1. */
  drive?: number;
  /** Peak level in dBFS after normalising, default -1. */
  peakDb?: number;
  stereo?: boolean;
}

/** Deterministic noise so the same spec renders the same file (handy for version control). */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) / 0xffffffff) * 2 - 1; };
}

export function renderSynth(spec: SynthSpec): Pcm {
  if (!(spec.seconds > 0 && spec.seconds <= 60)) throw new RangeError("seconds must be 0-60");
  if (!spec.layers.length || spec.layers.length > 16) throw new RangeError("1-16 layers");
  const n = Math.round(spec.seconds * RATE);
  const mix = new Float64Array(n);
  spec.layers.forEach((l, li) => {
    const noise = rng(0x9e3779b9 ^ (li * 7919));
    const f0 = l.freq ?? 220, f1 = l.freqEnd ?? f0;
    const sweep = Math.max(1, ((l.sweepMs ?? spec.seconds * 1000) / 1000) * RATE);
    const att = Math.max(1, ((l.attackMs ?? 1) / 1000) * RATE);
    const dec = l.decayMs ? (l.decayMs / 1000) * RATE : Infinity;
    const start = Math.round(((l.delayMs ?? 0) / 1000) * RATE);
    const lp = l.lowpassHz ? 1 - Math.exp((-2 * Math.PI * l.lowpassHz) / RATE) : 1;
    const hp = l.highpassHz ? Math.exp((-2 * Math.PI * l.highpassHz) / RATE) : 0;
    let phase = 0, lpState = 0, hpIn = 0, hpOut = 0;
    for (let i = start; i < n; i++) {
      const t = i - start;
      const f = t < sweep ? f0 * Math.pow(f1 / f0, t / sweep) : f1;
      phase = (phase + f / RATE) % 1;
      let x: number;
      switch (l.wave) {
        case "sine": x = Math.sin(2 * Math.PI * phase); break;
        case "triangle": x = 1 - 4 * Math.abs(phase - 0.5); break;
        case "square": x = phase < 0.5 ? 1 : -1; break;
        case "saw": x = 2 * phase - 1; break;
        case "noise": x = noise(); break;
      }
      lpState += lp * (x - lpState);
      x = lpState;
      if (hp) { const y = hp * (hpOut + x - hpIn); hpIn = x; hpOut = y; x = y; }
      const env = Math.min(1, t / att) * (dec === Infinity ? 1 : Math.exp(-t / dec));
      mix[i]! += x * env * (l.gain ?? 1);
    }
  });
  const drive = spec.drive ?? 1;
  let peak = 0;
  for (let i = 0; i < n; i++) { mix[i] = Math.tanh(mix[i]! * drive); peak = Math.max(peak, Math.abs(mix[i]!)); }
  const target = Math.pow(10, (spec.peakDb ?? -1) / 20);
  const g = peak ? (target / peak) * 32767 : 0;
  const ch = spec.stereo ? 2 : 1;
  const out = new Int16Array(n * ch);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = Math.round(mix[i]! * g);
  return { rate: RATE, channels: ch, samples: out };
}
