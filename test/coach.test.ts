import { describe, expect, test } from "bun:test";
import { estimateBpm, gridFit, offsetFromGrid, repetition, sixteenthMs, timing, transcribe } from "../src/coach/analysis";
import { Coach, padOutlier } from "../src/coach/coach";
import { context } from "../src/coach/llm";
import type { PadHit } from "../src/device/client";
import { notes } from "../src/formats/pattern";

/** A boom-bap bar at `bpm`: kick 0/10, snare 4/12, hats on 8ths, with per-pad skew (ms). */
function play(bpm: number, bars: number, opts: { hatSkew?: number; jitter?: number; velocity?: (pad: number, step: number) => number; t0?: number } = {}): PadHit[] {
  const p16 = sixteenthMs(bpm);
  const hits: PadHit[] = [];
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let b = 0; b < bars; b++) {
    const ev: Array<[number, number, number]> = [[0, 0, 0], [10, 0, 0], [4, 1, 0], [12, 1, 0], ...[0, 2, 4, 6, 8, 10, 12, 14].map((s) => [s, 2, opts.hatSkew ?? 0] as [number, number, number])];
    for (const [step, pad, skew] of ev) {
      hits.push({ t: (opts.t0 ?? 1_000_000) + (b * 16 + step) * p16 + skew + rand() * (opts.jitter ?? 0), pad, velocity: opts.velocity ? opts.velocity(pad, step) : 100, source: "midi" });
    }
  }
  return hits.sort((a, b) => a.t - b.t);
}

describe("analysis", () => {
  test("grid fit and offsets", () => {
    const p = 100;
    const { phase, r } = gridFit([30, 130, 230, 330], p);
    expect(Math.round(phase)).toBe(30);
    expect(r).toBeCloseTo(1, 5);
    expect(offsetFromGrid(95, 0, 100)).toBe(-5);
    expect(offsetFromGrid(105, 0, 100)).toBe(5);
  });
  test("tempo estimate", () => {
    for (const bpm of [80, 92, 120]) {
      const est = estimateBpm(play(bpm, 4, { jitter: 6 }).map((h) => h.t))!;
      expect(Math.abs(est.bpm - bpm)).toBeLessThan(1.5);
    }
  });
  test("timing and swing", () => {
    const t = timing(play(90, 4, { jitter: 4 }), 90)!;
    expect(Math.abs(t.meanOffsetMs)).toBeLessThan(5);
    expect(t.jitterMs).toBeLessThan(5);
    // swing: push the off-beat 16ths late
    const p16 = sixteenthMs(90);
    const swung: PadHit[] = [];
    for (let s = 0; s < 64; s++) swung.push({ t: s * p16 + (s % 2 ? p16 * 0.32 : 0), pad: 2, velocity: 90, source: "midi" });
    expect(timing(swung, 90)!.swingPercent).toBe(66);
  });
  test("per-pad outlier catches rushed hats", () => {
    const o = padOutlier(timing(play(90, 4, { hatSkew: -20 }), 90)!)!;
    expect(o.pad).toBe(2);
    expect(o.diff).toBeLessThan(-12);
    expect(padOutlier(timing(play(90, 4), 90)!)).toBeNull();
  });
  test("repetition", () => {
    expect(repetition([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3])).toEqual({ length: 3, repeats: 4 });
    expect(repetition([1, 2, 3, 4, 5, 6])).toBeNull();
  });
  test("transcription is aligned to the first hit and quantised", () => {
    const hits = play(90, 2, { jitter: 10 });
    const t = timing(hits, 90)!;
    const p = transcribe(hits, 90, t.phase, 0, hits[0]!.t);
    const kicks = notes(p).filter((n) => n.pad === 0).map((n) => n.tick / 120);
    expect(kicks).toEqual([0, 10, 16, 26]);
  });
});

describe("coach tips", () => {
  const names = new Array(160).fill("");
  names[0] = "KICK"; names[1] = "SNARE"; names[2] = "HAT"; names[8] = "VOX";
  const last = (h: PadHit[]) => h[h.length - 1]!.t;

  test("fixed velocity under DOOM OS names the DOOM OS shortcut", () => {
    const c = new Coach({ padNames: names, firmware: "doomos", bpm: 90 });
    const hits = play(90, 3);
    hits.forEach((h) => c.hit(h));
    const tips = c.tips(last(hits));
    expect(tips.find((t) => t.id === "fixed-velocity")!.text).toContain("SHIFT + pad 1");
  });
  test("stock mode does not cite DOOM OS shortcuts", () => {
    const c = new Coach({ padNames: names, firmware: "stock", bpm: 90 });
    const hits = play(90, 3);
    hits.forEach((h) => c.hit(h));
    for (const t of c.tips(last(hits))) expect(t.text).not.toContain("DOOM OS");
  });
  test("rushing, loose and praise", () => {
    const rush = new Coach({ bpm: 90 });
    const r = play(90, 3, { velocity: (p, s) => 70 + ((s * 7 + p * 13) % 50) }).map((h) => ({ ...h, t: h.t }));
    // Shift every hit early against an externally known grid (MIDI start at the true downbeat).
    rush.start(r[0]!.t + 25);
    for (let i = 0; i < 30; i++) rush.clock(r[0]!.t + 25 + i * (60000 / 90 / 24));
    r.forEach((h) => rush.hit(h));
    expect(rush.tips(last(r)).map((t) => t.id)).toContain("rushing");

    const loose = new Coach({ bpm: 90 });
    const l = play(90, 3, { jitter: 140 });
    l.forEach((h) => loose.hit(h));
    expect(loose.tips(last(l)).map((t) => t.id)).toContain("loose");

    const tight = new Coach({ bpm: 90 });
    const g = play(90, 3, { jitter: 4, velocity: (p, s) => 70 + ((s * 7 + p * 13) % 50) });
    g.forEach((h) => tight.hit(h));
    expect(tight.tips(last(g)).map((t) => t.id)).toEqual(["tight"]);
  });
  test("cooldown stops nagging", () => {
    const c = new Coach({ bpm: 90, cooldownMs: 20000 });
    const hits = play(90, 3, { jitter: 140 });
    hits.forEach((h) => c.hit(h));
    expect(c.tips(last(hits)).length).toBeGreaterThan(0);
    expect(c.tips(last(hits) + 1000).map((t) => t.id)).not.toContain("loose");
  });
  test("loop rut suggests an unused named pad", () => {
    const c = new Coach({ padNames: names, bpm: 90 });
    const hits = play(90, 10);
    hits.forEach((h) => c.hit(h));
    const rut = c.tips(last(hits)).find((t) => t.id === "loop-rut");
    expect(rut?.text).toContain("A9 (VOX)");
  });
  test("serial-only hits get the PAD Note Out hint once, and serial echoes of MIDI hits are dropped", () => {
    const c = new Coach({ bpm: 90 });
    const hits = play(90, 1).map((h) => ({ ...h, source: "serial" as const, velocity: null }));
    hits.forEach((h) => c.hit(h));
    expect(c.tips(last(hits)).map((t) => t.id)).toContain("serial-only");
    const d = new Coach();
    d.hit({ t: 1000, pad: 3, velocity: 90, source: "midi" });
    d.hit({ t: 1300, pad: 3, velocity: null, source: "serial" });
    expect(d.all.length).toBe(1);
  });
  test("MIDI clock sets tempo", () => {
    const c = new Coach();
    for (let i = 0; i < 49; i++) c.clock(i * (60000 / 100 / 24));
    expect(c.snapshot(0).bpm).toEqual({ value: 100, source: "clock" });
  });
  test("LLM context carries metrics, names and a transcription", () => {
    const c = new Coach({ padNames: names, firmware: "doomos", bpm: 90 });
    const hits = play(90, 2);
    hits.forEach((h) => c.hit(h));
    const ctx = context(c, c.snapshot(last(hits)));
    expect(ctx).toContain("A1 (KICK)");
    expect(ctx).toContain("SHIFT + pad 1");
    expect(ctx).toContain("|x... ");
  });
});
