/** Practice drills: compare playing with a target pattern. */
import { describe, expect, test } from "bun:test";
import type { PadHit } from "../src/device/client";
import { compareToTarget, type TargetNote } from "../src/analysis/drill";
import { sixteenthMs } from "../src/analysis/groove";

const KICK = 0, SNARE = 1, HAT = 2;
// One bar: kick on 1 and 3, snare on 2 and 4 (accented), closed hat on every 8th (soft).
const target: TargetNote[] = [
  { step: 0, pad: KICK, velocity: 120 }, { step: 8, pad: KICK, velocity: 120 },
  { step: 4, pad: SNARE, velocity: 120 }, { step: 12, pad: SNARE, velocity: 120 },
  ...[0, 2, 4, 6, 8, 10, 12, 14].map((step) => ({ step, pad: HAT, velocity: 70 })),
];

/** Play the target from `startStep` for `steps` steps, with per-note offsets and edits. */
function play(o: { bpm: number; startStep?: number; steps: number; lateMs?: (pad: number) => number; skip?: (absStep: number, pad: number) => boolean; velocity?: (n: TargetNote) => number }): PadHit[] {
  const p16 = sixteenthMs(o.bpm);
  const out: PadHit[] = [];
  const t0 = 1_000_000;
  for (let i = 0; i < o.steps; i++) {
    const s = (o.startStep ?? 0) + i;
    for (const n of target.filter((n) => n.step === s % 16)) {
      if (o.skip?.(s, n.pad)) continue;
      out.push({ t: t0 + i * p16 + (o.lateMs?.(n.pad) ?? 0), pad: n.pad, velocity: o.velocity ? o.velocity(n) : n.velocity!, source: "midi" });
    }
  }
  return out;
}

describe("drill comparison", () => {
  test("a clean take scores 100, and timing is measured per pad", () => {
    const r = compareToTarget(play({ bpm: 90, steps: 32 }), { notes: target, steps: 16 }, 90);
    expect(r.score).toEqual({ percent: 100, expected: 24, hit: 24, missed: 0, extra: 0 });
    expect(r.loops).toBe(1.9); // the last hit is on step 30 of 32
    expect(r.startedAtStep).toBe(0);
    expect(r.timing).toMatchObject({ against: "your own average" });
    expect(r.timing!.meanOffsetMs).toBeUndefined();
    expect(r.grid).toContain("|X-X- X-X- X-X- X-X-|");
  });

  test("finds where in the loop they started, what they missed and added", () => {
    const hits = play({ bpm: 90, startStep: 4, steps: 32, skip: (s, pad) => pad === SNARE && s === 28 });
    // An extra kick on step 6 of the first bar.
    const p16 = sixteenthMs(90);
    hits.push({ t: 1_000_000 + 2 * p16, pad: KICK, velocity: 100, source: "midi" });
    hits.sort((a, b) => a.t - b.t);
    const r = compareToTarget(hits, { notes: target, steps: 16 }, 90);
    expect(r.startedAtStep).toBe(4);
    expect(r.score.missed).toBe(1);
    expect(r.score.extra).toBe(1);
    expect(r.mostMissed).toEqual([{ step: 12, pad: "A2", missed: 1, of: 2 }]);
    expect(r.extras).toEqual([{ step: 6, pad: "A1", count: 1 }]);
    const snare = r.perPad.find((p) => p.pad === "A2")!;
    expect(snare).toMatchObject({ expected: 4, hit: 3, missed: 1 });
    expect(r.grid).toMatch(/A1 .*\|X--- --\+- X--- ----\|/);
    expect(r.grid).toMatch(/A2 .*\|---- X--- ---- \/---\|/);
  });

  test("a part played late shows up against the others", () => {
    const r = compareToTarget(play({ bpm: 100, steps: 64, lateMs: (pad) => (pad === SNARE ? 30 : 0) }), { notes: target, steps: 16 }, 100);
    const snare = r.perPad.find((p) => p.pad === "A2")!.meanOffsetMs!;
    const hat = r.perPad.find((p) => p.pad === "A3")!.meanOffsetMs!;
    expect(snare - hat).toBeGreaterThan(25);
    expect(r.score.percent).toBe(100);
  });

  test("with MIDI clock, a take that leans late says so", () => {
    const hits = play({ bpm: 90, steps: 32, lateMs: () => 25 });
    const r = compareToTarget(hits, { notes: target, steps: 16 }, 90, { reference: { bpm: 90, startMs: 1_000_000, against: "MIDI clock" } });
    expect(r.timing!.against).toBe("MIDI clock");
    expect(r.timing!.meanOffsetMs).toBeCloseTo(25, 0);
    expect(r.score.percent).toBe(100);
    expect(r.offBySteps).toBeUndefined();
  });

  test("against a click: joining mid-loop is fine, starting off the beat is reported", () => {
    const p16 = sixteenthMs(90);
    const click = (startMs: number) => ({ reference: { bpm: 90, startMs, against: "the click" as const } });
    // Came in on beat 2 of the loop, in time with the click (step 0 was 4 16ths before the first hit).
    const joined = compareToTarget(play({ bpm: 90, startStep: 4, steps: 28, lateMs: () => -12 }), { notes: target, steps: 16 }, 90, click(1_000_000 - 4 * p16));
    expect(joined.startedAtStep).toBe(4);
    expect(joined.offBySteps).toBeUndefined();
    expect(joined.score.percent).toBe(100);
    expect(joined.timing).toMatchObject({ against: "the click" });
    expect(joined.timing!.meanOffsetMs).toBeCloseTo(-12, 0);
    // Played the loop from its start, but a beat after the click's downbeat.
    const late = compareToTarget(play({ bpm: 90, steps: 32 }), { notes: target, steps: 16 }, 90, click(1_000_000 - 4 * p16));
    expect(late.offBySteps).toBe(4);
    expect(late.score.percent).toBe(100);
    const early = compareToTarget(play({ bpm: 90, steps: 32 }), { notes: target, steps: 16 }, 90, click(1_000_000 + 2 * p16));
    expect(early.offBySteps).toBe(-2);
  });

  test("against a click, a tap in the count-in is one extra, not a bar of misses", () => {
    const p16 = sixteenthMs(90);
    const take = play({ bpm: 90, steps: 32 });
    const tap: PadHit = { t: 1_000_000 - 16 * p16, pad: KICK, velocity: 90, source: "midi" };
    const r = compareToTarget([tap, ...take], { notes: target, steps: 16 }, 90, { reference: { bpm: 90, startMs: 1_000_000, against: "the click" } });
    expect(r.score).toMatchObject({ expected: 24, hit: 24, missed: 0, extra: 1 });
    expect(r.startedAtStep).toBe(0);
  });

  test("against a click, a short take a beat late is read as late, not as misses", () => {
    // Four on the floor, off-beat hats, one snare on beat 2.
    const t: TargetNote[] = [0, 4, 8, 12].map((step) => ({ step, pad: KICK })).concat([2, 6, 10, 14].map((step) => ({ step, pad: HAT })), [{ step: 4, pad: SNARE }]);
    const p16 = sixteenthMs(90);
    const hits: PadHit[] = t.map((n) => ({ t: 1_000_000 + (n.step + 4) * p16, pad: n.pad, velocity: 100, source: "midi" as const })).sort((a, b) => a.t - b.t);
    const r = compareToTarget(hits, { notes: t, steps: 16 }, 90, { reference: { bpm: 90, startMs: 1_000_000, against: "the click" } });
    expect(r.offBySteps).toBe(4);
    expect(r.perPad.find((p) => p.pad === "A2")).toMatchObject({ hit: 1, missed: 0, extra: 0 });
  });

  test("against a click, the bar line beats a half-bar shift that fits as well", () => {
    // Kick and snare repeat every 8 steps: shifted by half a bar it matches just as many hits.
    const half: TargetNote[] = [{ step: 0, pad: KICK }, { step: 4, pad: SNARE }, { step: 8, pad: KICK }, { step: 12, pad: SNARE }];
    const p16 = sixteenthMs(90);
    const hits: PadHit[] = [];
    for (let s = 8; s < 40; s++) for (const n of half) if (n.step === s % 16) hits.push({ t: 1_000_000 + s * p16, pad: n.pad, velocity: 100, source: "midi" });
    const r = compareToTarget(hits, { notes: half, steps: 16 }, 90, { reference: { bpm: 90, startMs: 1_000_000, against: "the click" } });
    expect(r.startedAtStep).toBe(8);
    expect(r.offBySteps).toBeUndefined();
  });

  test("accents: velocity on loud vs soft target notes", () => {
    const flat = compareToTarget(play({ bpm: 90, steps: 16, velocity: () => 100 }), { notes: target, steps: 16 }, 90);
    expect(flat.accents).toEqual({ loudTargetMeanVelocity: 100, softTargetMeanVelocity: 100 });
    const shaped = compareToTarget(play({ bpm: 90, steps: 16 }), { notes: target, steps: 16 }, 90);
    expect(shaped.accents).toEqual({ loudTargetMeanVelocity: 120, softTargetMeanVelocity: 70 });
  });

  test("when two alignments explain the playing equally, the one that lands on the one wins", () => {
    // Kick and snare repeat every 8 steps, so shifting by half a bar matches as many hits.
    const sparse: TargetNote[] = [{ step: 0, pad: KICK }, { step: 8, pad: KICK }, { step: 4, pad: SNARE }, { step: 12, pad: SNARE }, { step: 14, pad: HAT }];
    // The player: kick on 0 and 10, snare on 4 and 12, hats on every 8th; listening starts mid-bar.
    const groove: Array<[number, number]> = [[0, KICK], [10, KICK], [4, SNARE], [12, SNARE], ...[0, 2, 4, 6, 8, 10, 12, 14].map((st) => [st, HAT] as [number, number])];
    const p16 = sixteenthMs(90);
    for (const from of [0, 6, 9]) {
      const hits: PadHit[] = [];
      for (let s = from; s < from + 40; s++) for (const [st, pad] of groove) if (st === s % 16) hits.push({ t: 1_000_000 + s * p16, pad, velocity: 100, source: "midi" });
      const r = compareToTarget(hits, { notes: sparse, steps: 16 }, 90);
      expect(r.mostMissed[0]).toMatchObject({ step: 8, pad: "A1" });
      expect(r.grid).toMatch(/A1 .*\|X--- ---- \.-\+- ----\|/);
      expect(r.perPad.find((p) => p.pad === "A1")!.extra).toBeGreaterThanOrEqual(2);
    }
  });

  test("says why it can't compare", () => {
    expect(() => compareToTarget([], { notes: target, steps: 16 }, 90)).toThrow("not enough playing");
    expect(() => compareToTarget(play({ bpm: 90, steps: 4 }), { notes: [], steps: 16 }, 90)).toThrow("no notes");
  });
});
