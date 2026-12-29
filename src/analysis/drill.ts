/**
 * Compare what someone played with a target pattern: which notes they hit, missed or added,
 * and how early or late. For practice drills ("play this pattern back to me").
 *
 * With a reference (MIDI clock, or a click or demo this server played) the hits go on its grid and
 * the loop lines up on its bars. Without one there's no shared downbeat, so the hits are put on a
 * 16th grid fitted to them, and the target loop is lined up wherever it matches the most hits.
 */
import type { PadHit } from "../device/client";
import { padLabel } from "../formats/pads";
import { gridFit, OWN_AVERAGE_NOTE, sixteenthMs, type Against, type Reference } from "./groove";

export interface TargetNote { step: number; pad: number; velocity?: number }
export interface Target { notes: TargetNote[]; steps: number; /** Default 16 (4/4). */ stepsPerBar?: number }

export interface DrillReport {
  bpm: number;
  /** How many times through the target the hits cover. */
  loops: number;
  /** The target step the first hit landed on. */
  startedAtStep: number;
  score: { percent: number; expected: number; hit: number; missed: number; extra: number };
  /**
   * With a reference, 16ths the take sat off its bars (+ = late, e.g. started a beat late: 4).
   * Only present when not 0.
   */
  offBySteps?: number;
  /**
   * Hit notes only; negative = early. Without a reference the grid is fitted to the playing itself,
   * so offsets are against the person's own average: they show parts ahead of or behind each other,
   * and spread, but not whether the whole take leaned early or late (meanOffsetMs is left out).
   */
  timing: { against: Against; meanOffsetMs?: number; spreadMs: number; note?: string } | null;
  perPad: Array<{ pad: string; name: string; expected: number; hit: number; missed: number; extra: number; meanOffsetMs: number | null }>;
  mostMissed: Array<{ step: number; pad: string; missed: number; of: number }>;
  extras: Array<{ step: number; pad: string; count: number }>;
  /** Accents: mean velocity on loud (>= 100) and soft target notes, when the target has both. */
  accents: { loudTargetMeanVelocity: number; softTargetMeanVelocity: number } | null;
  grid: string;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function compareToTarget(hits: PadHit[], target: Target, bpm: number, opts: { reference?: Reference; padNames?: string[] } = {}): DrillReport {
  const L = target.steps;
  if (!Number.isInteger(L) || L < 1) throw new RangeError("target needs at least one step");
  if (!target.notes.length) throw new Error("the target pattern has no notes");
  if (hits.length < 2) throw new Error(`not enough playing to compare: ${hits.length} hit(s)`);
  const names = opts.padNames ?? [];
  const nm = (pad: number) => names[pad]?.trim() ?? "";
  const p16 = sixteenthMs(bpm);
  const t0 = hits[0]!.t;
  const ref = opts.reference;
  const phase = ref?.startMs ?? t0 + gridFit(hits.map((h) => h.t - t0), p16).phase;
  const placed = hits.map((h) => {
    const pos = (h.t - phase) / p16;
    const idx = Math.round(pos);
    return { hit: h, idx, devMs: (pos - idx) * p16 };
  });

  const wanted = new Map<string, TargetNote>();
  for (const n of target.notes) wanted.set(`${((n.step % L) + L) % L}:${n.pad}`, n);
  const mod = (s: number) => ((s % L) + L) % L;

  // Line the loop up where it explains the most hits. Alignments within ~5% of the best (a target
  // that repeats within the loop, plus edge effects of a partial take) count as tied: then prefer
  // the reference's bar lines, then more hits on the one (step 0), then more matches, then the
  // first hit nearest step 0. With a reference, step 0 is the reference's first downbeat.
  const B = target.stepsPerBar ?? 16;
  const onBar = (o: number) => (ref ? Number(mod(o) % B === 0) : 0);
  const cands = Array.from({ length: L }, (_, o) => {
    let score = 0, one = 0;
    for (const p of placed) {
      if (!wanted.has(`${mod(p.idx + o)}:${p.hit.pad}`)) continue;
      score++;
      if (mod(p.idx + o) === 0) one++;
    }
    return { o, score, one, first: mod(placed[0]!.idx + o) };
  });
  const top = Math.max(...cands.map((c) => c.score));
  // With a reference, small takes need an exact tie before the bar line wins.
  const tol = ref ? Math.floor(top * 0.05) : Math.max(1, Math.floor(top * 0.05));
  const best = cands.filter((c) => c.score >= top - tol).sort((a, b) => onBar(b.o) - onBar(a.o) || b.one - a.one || b.score - a.score || a.first - b.first)[0]!;
  // Offset o maps played step i to target step i + o; a take that started k 16ths late needs o = -k.
  const shift = ref ? -((((best.o % B) + B + B / 2) % B) - B / 2) : 0;
  const abs = placed.map((p) => ({ ...p, step: p.idx + best.o }));
  // With a reference, hits more than an eighth before its step 0 (a tap in the count-in) don't
  // stretch the take back a bar: they only count as extras.
  const inTake = ref ? abs.filter((a) => a.idx >= -2) : abs;
  const first = (inTake.length ? inTake : abs).reduce((a, b) => (b.step < a.step ? b : a));
  const from = first.step;
  const to = Math.max(...abs.map((a) => a.step));

  // Expected notes over the steps the playing covers, matched to hits on the same pad and step.
  const used = new Set<number>();
  const cells = new Map<string, { expected: number; hit: number; extra: number }>();
  const cell = (step: number, pad: number) => {
    const k = `${mod(step)}:${pad}`;
    if (!cells.has(k)) cells.set(k, { expected: 0, hit: 0, extra: 0 });
    return cells.get(k)!;
  };
  const matched: Array<{ pad: number; devMs: number; velocity: number | null; targetVelocity: number }> = [];
  let expected = 0;
  for (let s = from; s <= to; s++) {
    for (const n of target.notes) {
      if (mod(n.step) !== mod(s)) continue;
      expected++;
      const c = cell(s, n.pad);
      c.expected++;
      const i = abs.findIndex((a, j) => !used.has(j) && a.step === s && a.hit.pad === n.pad);
      if (i < 0) continue;
      used.add(i);
      c.hit++;
      matched.push({ pad: n.pad, devMs: abs[i]!.devMs, velocity: abs[i]!.hit.velocity, targetVelocity: n.velocity ?? 110 });
    }
  }
  const extraHits = abs.filter((_, j) => !used.has(j));
  for (const a of extraHits) cell(a.step, a.hit.pad).extra++;

  const pads = [...new Set([...target.notes.map((n) => n.pad), ...extraHits.map((a) => a.hit.pad)])].sort((a, b) => a - b);
  const perPad = pads.map((pad) => {
    const cs = [...cells].filter(([k]) => Number(k.split(":")[1]) === pad).map(([, c]) => c);
    const exp = cs.reduce((a, c) => a + c.expected, 0), hit = cs.reduce((a, c) => a + c.hit, 0), extra = cs.reduce((a, c) => a + c.extra, 0);
    const offs = matched.filter((m) => m.pad === pad).map((m) => m.devMs);
    return { pad: padLabel(pad), name: nm(pad), expected: exp, hit, missed: exp - hit, extra, meanOffsetMs: offs.length ? r1(avg(offs)) : null };
  });

  const devs = matched.map((m) => m.devMs);
  const mean = devs.length ? avg(devs) : 0;
  const loud = matched.filter((m) => m.targetVelocity >= 100 && m.velocity !== null);
  const soft = matched.filter((m) => m.targetVelocity < 100 && m.velocity !== null);
  const hit = matched.length;

  const cellList = [...cells].map(([k, c]) => ({ step: Number(k.split(":")[0]), pad: Number(k.split(":")[1]), ...c }));
  return {
    bpm,
    loops: r1((to - from + 1) / L),
    startedAtStep: mod(first.step),
    ...(shift ? { offBySteps: shift } : {}),
    score: { percent: Math.round((100 * hit) / Math.max(1, expected + extraHits.length)), expected, hit, missed: expected - hit, extra: extraHits.length },
    timing: devs.length
      ? { against: ref?.against ?? "your own average", ...(ref ? { meanOffsetMs: r1(mean) } : {}), spreadMs: r1(Math.sqrt(avg(devs.map((d) => (d - mean) ** 2)))), ...(ref ? {} : { note: OWN_AVERAGE_NOTE }) }
      : null,
    perPad,
    mostMissed: cellList.filter((c) => c.expected > c.hit).sort((a, b) => b.expected - b.hit - (a.expected - a.hit) || a.step - b.step).slice(0, 5)
      .map((c) => ({ step: c.step, pad: padLabel(c.pad), missed: c.expected - c.hit, of: c.expected })),
    extras: cellList.filter((c) => c.extra).sort((a, b) => b.extra - a.extra || a.step - b.step).slice(0, 5).map((c) => ({ step: c.step, pad: padLabel(c.pad), count: c.extra })),
    accents: loud.length && soft.length ? { loudTargetMeanVelocity: r1(avg(loud.map((m) => m.velocity!))), softTargetMeanVelocity: r1(avg(soft.map((m) => m.velocity!))) } : null,
    grid: drillGrid(L, pads, cells, nm),
  };
}

/** One row per pad, one column per target step: X all hit, / some hit, . all missed, + extra hits, - nothing. */
function drillGrid(L: number, pads: number[], cells: Map<string, { expected: number; hit: number; extra: number }>, nm: (p: number) => string): string {
  const lines = ["# X = hit every time, / = sometimes, . = missed, + = extra hits, - = rest"];
  for (const pad of pads) {
    const row: string[] = [];
    for (let s = 0; s < L; s++) {
      const c = cells.get(`${s}:${pad}`);
      row.push(!c ? "-" : c.expected ? (c.hit === c.expected ? "X" : c.hit ? "/" : ".") : c.extra ? "+" : "-");
    }
    const beats: string[] = [];
    for (let s = 0; s < L; s += 4) beats.push(row.slice(s, s + 4).join(""));
    const bars: string[] = [];
    for (let b = 0; b < beats.length; b += 4) bars.push(beats.slice(b, b + 4).join(" "));
    lines.push(`${padLabel(pad).padEnd(3)} ${nm(pad).slice(0, 12).padEnd(12)} |${bars.join(" | ")}|`);
  }
  return lines.join("\n") + "\n";
}
