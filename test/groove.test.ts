import { describe, expect, test } from "bun:test";
import { estimateBpm, gridFit, grooveReport, offsetFromGrid, padOutlier, repetition, sixteenthMs, timing, transcribe } from "../src/analysis/groove";
import type { PadHit } from "../src/device/client";
import { notes } from "../src/formats/pattern";
import { patternToSteps, stepsToPattern } from "../src/formats/steps";
import { EventLog } from "../src/live/events";
import { onClock } from "./clock";
import { run } from "./run";

/** A boom-bap bar at `bpm`: kick 0/10, snare 4/12, hats on 8ths, with per-pad skew (ms). */
export function play(bpm: number, bars: number, opts: { hatSkew?: number; kickSkew?: number; jitter?: number; velocity?: (pad: number, step: number) => number; t0?: number } = {}): PadHit[] {
  const p16 = sixteenthMs(bpm);
  const hits: PadHit[] = [];
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let b = 0; b < bars; b++) {
    const ev: Array<[number, number, number]> = [[0, 0, opts.kickSkew ?? 0], [10, 0, opts.kickSkew ?? 0], [4, 1, 0], [12, 1, 0], ...[0, 2, 4, 6, 8, 10, 12, 14].map((s) => [s, 2, opts.hatSkew ?? 0] as [number, number, number])];
    for (const [step, pad, skew] of ev) {
      hits.push({ t: (opts.t0 ?? 1_000_000) + (b * 16 + step) * p16 + skew + rand() * (opts.jitter ?? 0), pad, velocity: opts.velocity ? opts.velocity(pad, step) : 100, source: "midi" });
    }
  }
  return hits.sort((a, b) => a.t - b.t);
}

describe("groove analysis", () => {
  test("grid fit and offsets", () => {
    const { phase, r } = gridFit([30, 130, 230, 330], 100);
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
    const p16 = sixteenthMs(90);
    const swung: PadHit[] = [];
    for (let s = 0; s < 64; s++) swung.push({ t: s * p16 + (s % 2 ? p16 * 0.32 : 0), pad: 2, velocity: 90, source: "midi" });
    expect(timing(swung, 90)!.swingPercent).toBe(66);
  });
  test("per-pad outlier finds rushed hats", () => {
    const o = padOutlier(timing(play(90, 4, { hatSkew: -20 }), 90)!)!;
    expect(o.pad).toBe(2);
    expect(o.diffMs).toBeLessThan(-12);
    expect(padOutlier(timing(play(90, 4), 90)!)).toBeNull();
  });
  test("busy hats that rush are the outlier, not a kick that drags less", () => {
    // Against the snare: hats 18 ms early, kick 8 ms late. There are four hats to each kick.
    const o = padOutlier(timing(play(120, 4, { hatSkew: -18, kickSkew: 8 }), 120)!)!;
    expect(o.pad).toBe(2);
    expect(o.diffMs).toBeCloseTo(-22, 5);
  });
  test("repetition", () => {
    expect(repetition([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3])).toEqual({ length: 3, repeats: 4 });
    expect(repetition([1, 2, 3, 4, 5, 6])).toBeNull();
  });
  test("transcription is aligned to the first hit and quantised", () => {
    const hits = play(90, 2, { jitter: 10 });
    const t = timing(hits, 90)!;
    const kicks = notes(transcribe(hits, 90, t.phase, 0, hits[0]!.t)).filter((n) => n.pad === 0).map((n) => n.tick / 120);
    expect(kicks).toEqual([0, 10, 16, 26]);
  });
  test("grooveReport is plain measurement with pad names", () => {
    const names = new Array(160).fill("");
    names[0] = "KICK"; names[2] = "HAT";
    const r = grooveReport(play(90, 4, { hatSkew: -20 }), { padNames: names });
    expect(r.tempo).toEqual({ bpm: 90, source: "estimate" });
    expect(r.timing!.outlier).toMatchObject({ pad: "A3", name: "HAT" });
    expect(r.dynamics!.allSameVelocity).toBe(true);
    expect(r.padsUsed[0]).toEqual({ pad: "A3", name: "HAT", hits: 32 });
    expect(r.grid).toContain("A1  KICK");
    expect(grooveReport(play(90, 2), { bpm: 90 }).tempo).toEqual({ bpm: 90, source: "given" });
    expect(grooveReport(play(90, 2), { bpm: 90, clockBpm: 91.04 }).tempo).toEqual({ bpm: 91, source: "clock" });
    expect(grooveReport([]).timing).toBeNull();
  });

  test("against a known grid, a take that drags says so; without one, no overall offset", () => {
    // Everything 15 ms behind a click whose bar starts at t0.
    const late = play(90, 4).map((h) => ({ ...h, t: h.t + 15 }));
    const r = grooveReport(late, { reference: { bpm: 90, startMs: 1_000_000, against: "the click" } });
    expect(r.tempo).toEqual({ bpm: 90, source: "playback" });
    expect(r.timing).toMatchObject({ against: "the click" });
    expect(r.timing!.meanOffsetMs).toBeCloseTo(15, 0);
    expect(r.grid).toContain("A1               |x... .... ..x. .... | x... .... ..x. ....");
    const own = grooveReport(late, { bpm: 90 });
    expect(own.timing!.against).toBe("your own average");
    expect(own.timing!.meanOffsetMs).toBeUndefined();
    // MIDI clock with no start seen: tempo from the clock, but the grid is fitted to the playing.
    expect(grooveReport(late, { clockBpm: 90 }).timing!.against).toBe("your own average");
  });
});

describe("step notation", () => {
  test("round-trips and drops bad notes", () => {
    const { pattern, dropped } = stepsToPattern([
      { step: 0, pad: "A1", velocity: 120 },
      { step: 4, pad: "a2", lengthSteps: 2 },
      { step: 16, pad: "A1" }, // past 1 bar
      { step: 1, pad: "K1" }, // no bank K
    ], 1);
    expect(dropped).toBe(2);
    const back = patternToSteps(pattern);
    expect(back.bars).toBe(1);
    expect(back.notes).toEqual([{ step: 0, pad: "A1", velocity: 120, lengthSteps: 1 }, { step: 4, pad: "A2", velocity: 110, lengthSteps: 2 }]);
    expect(() => stepsToPattern([], 0)).toThrow();
  });
});

describe("event log", () => {
  test("cursor, type filter, limit and window", () => {
    const log = new EventLog(5);
    for (let i = 0; i < 7; i++) log.push({ type: "transport", kind: i % 2 ? "start" : "stop" }, 1000 + i);
    expect(log.cursor).toBe(7);
    expect(log.since(0).map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]); // ring of 5
    expect(log.since(5).length).toBe(2);
    expect(log.since(0, { limit: 2 }).map((e) => e.seq)).toEqual([6, 7]);
    expect(log.since(0, { types: ["pad"] })).toEqual([]);
    expect(log.window(1005).length).toBe(2);
  });
  test("wait resolves on the next matching event, or times out empty", () => onClock(async (clock) => {
    const log = new EventLog();
    const p = run(log.wait(0, 2000, ["pad"]));
    log.push({ type: "transport", kind: "start" });
    const t0 = clock.now();
    clock.in(20, () => log.push({ type: "pad", pad: "A1", name: "", velocity: 90, source: "midi" }));
    const got = await clock.until(p);
    expect(clock.now() - t0).toBe(20);
    expect(got.map((e) => e.type)).toEqual(["pad"]);
    expect(await clock.until(run(log.wait(log.cursor, 50)))).toEqual([]);
    expect(clock.now() - t0).toBe(70);
  }));
});
