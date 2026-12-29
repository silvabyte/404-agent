/** Sample analysis: transients, tempo guesses and chop points, on synthetic loops with known hits. */
import { describe, expect, test } from "bun:test";
import type { Pcm } from "../src/audio/pcm";
import { analyzeSample, detectOnsets, equalChops, guessTempo, transientChops } from "../src/analysis/sample";

const RATE = 48000;

/** A loop with decaying hits at the given frames: kicks (low sine) and hats (noise), plus quiet hiss. */
function loop(seconds: number, hits: Array<{ at: number; kind: "kick" | "hat"; gain?: number }>, channels = 2): Pcm {
  const n = Math.round(seconds * RATE);
  const mono = new Float64Array(n);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let i = 0; i < n; i++) mono[i] = rnd() * 0.002;
  for (const h of hits) {
    const g = h.gain ?? 1;
    for (let i = 0; i < RATE * 0.25 && h.at + i < n; i++) {
      const t = i / RATE;
      mono[h.at + i] = mono[h.at + i]! + (h.kind === "kick" ? g * 0.8 * Math.sin(2 * Math.PI * (55 + 100 * Math.exp(-t * 30)) * t) * Math.exp(-t * 12) : g * 0.4 * rnd() * Math.exp(-t * 60));
    }
  }
  const samples = new Int16Array(n * channels);
  for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) samples[i * channels + c] = Math.max(-32768, Math.min(32767, Math.round(mono[i]! * 32767)));
  return { rate: RATE, channels, samples };
}

const bpm = 90;
const eighth = Math.round((60 / bpm / 2) * RATE);
// Two bars of 8ths at 90 BPM: kicks on the beat, hats off the beat.
const hits = Array.from({ length: 16 }, (_, i) => ({ at: i * eighth, kind: (i % 2 ? "hat" : "kick") as "kick" | "hat" }));
const twoBars = loop((8 * 60) / bpm, hits);

describe("sample analysis", () => {
  test("finds every hit within 3 ms, and nothing else", () => {
    const on = detectOnsets(twoBars);
    expect(on.length).toBe(hits.length);
    for (const h of hits) {
      const near = on.find((o) => Math.abs(o.frame - h.at) <= 144);
      expect(near).toBeDefined();
      // Never after the attack: a chop there would clip the hit.
      expect(near!.frame).toBeLessThanOrEqual(h.at + 16);
    }
  });

  test("guesses a loop's tempo from its length and transients", () => {
    const t = guessTempo(detectOnsets(twoBars), twoBars.samples.length / 2);
    expect(t).toMatchObject({ bpm: 90, beats: 8, from: "loop-length" });
    expect(t!.confidence).toBeGreaterThan(0.8);
  });

  test("a one-shot has no tempo, and silence has no transients", () => {
    const kick = loop(0.5, [{ at: 0, kind: "kick" }]);
    expect(guessTempo(detectOnsets(kick), kick.samples.length / 2)).toBeNull();
    expect(detectOnsets({ rate: RATE, channels: 1, samples: new Int16Array(RATE) })).toEqual([]);
  });

  test("report: level, silence at the ends, onsets in frames and ms", () => {
    const padded = loop(1, [{ at: 12000, kind: "kick" }], 1);
    const r = analyzeSample(padded);
    expect(r).toMatchObject({ seconds: 1, frames: 48000, channels: 1, transients: 1 });
    expect(r.peakDb).toBeLessThan(0);
    expect(r.peakDb).toBeGreaterThan(-6);
    expect(r.silence.leadingFrames).toBeGreaterThan(11800);
    expect(r.silence.leadingFrames).toBeLessThan(12048);
    expect(r.silence.trailingFrames).toBeGreaterThan(10000);
    expect(r.onsets[0]!.ms).toBeCloseTo(r.onsets[0]!.frame / 48, 1);
  });

  test("equal chops start each slice, first at the start point", () => {
    expect(equalChops(0, 800, 4)).toEqual([0, 200, 400, 600]);
    expect(equalChops(100, 400, 3)).toEqual([100, 200, 300]);
  });

  test("transient chops snap even divisions to nearby hits, and stay spread on even loops", () => {
    const frames = twoBars.samples.length / 2;
    const on = detectOnsets(twoBars);
    const four = transientChops(on, 0, frames, 4);
    expect(four.points.length).toBe(4);
    expect(four.points[0]).toBe(0);
    expect(four.filled).toBe(0);
    // Each cut lands on the hit at its quarter of the loop (beats 3, 5 and 7: kicks).
    four.points.slice(1).forEach((p, i) => expect(Math.abs(p - hits[(i + 1) * 4]!.at)).toBeLessThanOrEqual(144));
    const sixteen = transientChops(on, 0, frames, 16);
    expect(sixteen.points.length).toBe(16);
    expect(sixteen.filled).toBe(0);
    sixteen.points.forEach((p, i) => expect(Math.abs(p - hits[i]!.at)).toBeLessThanOrEqual(144));
    // Hits that are all the same level don't bunch up at the start.
    const even = loop(4, Array.from({ length: 16 }, (_, i) => ({ at: i * 12000, kind: "kick" as const })));
    const eight = transientChops(detectOnsets(even), 0, 192000, 8);
    eight.points.forEach((p, i) => expect(Math.abs(p - i * 24000)).toBeLessThanOrEqual(144));
  });

  test("a cut with no hit nearby stays on its even division", () => {
    const sparse = loop(2, [{ at: 0, kind: "kick" }, { at: 48000, kind: "kick" }]);
    const r = transientChops(detectOnsets(sparse), 0, 96000, 4);
    expect(r.points[0]).toBe(0);
    expect(r.points[1]).toBe(24000);
    expect(Math.abs(r.points[2]! - 48000)).toBeLessThanOrEqual(144);
    expect(r.points[3]).toBe(72000);
    expect(r.filled).toBe(2);
  });

  test("a louder hit a little off the division beats a quiet one right on it", () => {
    const pcm = loop(2, [{ at: 0, kind: "kick" }, { at: 48000, kind: "hat", gain: 0.3 }, { at: 52000, kind: "kick" }]);
    const r = transientChops(detectOnsets(pcm), 0, 96000, 2);
    expect(Math.abs(r.points[1]! - 52000)).toBeLessThanOrEqual(144);
  });

  test("silence reports a -120 dB floor, not -Infinity", () => {
    const r = analyzeSample({ rate: RATE, channels: 1, samples: new Int16Array(4800) });
    expect(r.peakDb).toBe(-120);
    expect(r.rmsDb).toBe(-120);
    expect(JSON.parse(JSON.stringify(r)).peakDb).toBe(-120);
  });
});
