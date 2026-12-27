/** Generate patterns from words (Claude) or from Euclidean rhythms (offline), in the project's own pad vocabulary. */
import { z } from "zod";
import { renderGrid } from "../formats/grid";
import { padLabel, parsePadLabel } from "../formats/pads";
import { buildPattern, PPQ, type Pattern } from "../formats/pattern";
import { askStructured } from "./claude";

export interface ProjectContext {
  name: string | null;
  tempo: number;
  padNames: string[];
  existing: Array<{ slot: number; pattern: Pattern }>;
}

const GenSchema = z.object({
  bars: z.number().int().describe("1, 2, 4 or 8"),
  notes: z.array(z.object({
    step: z.number().int().describe("16th-note step from 0"),
    pad: z.string().describe("Pad label like A1 or C13"),
    velocity: z.number().int().describe("1-127"),
    lengthSteps: z.number().int().describe("Gate length in 16th steps, at least 1"),
  })),
  explanation: z.string().describe("Two or three sentences on what you wrote and why"),
});
export type Generated = z.infer<typeof GenSchema>;

const SYSTEM = `You write drum and sample patterns for a Roland SP-404MKII. Patterns are 16th-note step grids in 4/4.
Use only the pads you are given; choose them by their sample names (a pad named KICK is a kick drum). Unnamed pads have unknown sounds; avoid them unless asked.
Write playable, musical patterns with dynamics: accents around 110-127, ghost notes around 40-70. Keep it idiomatic for the genre asked for.`;

export function contextText(ctx: ProjectContext): string {
  const named = ctx.padNames.map((n, i) => ({ n: n.trim(), i })).filter((x) => x.n);
  const pads = named.length ? named.map((x) => `${padLabel(x.i)}: ${x.n}`).join("\n") : "(no pad names; bank A pads A1-A16 hold samples)";
  const names = Object.fromEntries(ctx.padNames.map((n, i) => [i, n]));
  const existing = ctx.existing.slice(0, 4).map((e) => `Pattern ${padLabel(e.slot)}:\n${renderGrid(e.pattern, names)}`).join("\n");
  return `Project: ${ctx.name ?? "(unnamed)"} at ${ctx.tempo} BPM.\nPads:\n${pads}\n${existing ? `\nExisting patterns for reference:\n${existing}` : ""}`;
}

export function toPattern(g: Generated, allowedPads?: Set<number>): { pattern: Pattern; dropped: number } {
  const bars = [1, 2, 4, 8].includes(g.bars) ? g.bars : 2;
  let dropped = 0;
  const ns = [];
  for (const n of g.notes) {
    let pad: number;
    try { pad = parsePadLabel(n.pad); } catch { dropped++; continue; }
    if ((allowedPads && !allowedPads.has(pad)) || n.step < 0 || n.step >= bars * 16) { dropped++; continue; }
    ns.push({ tick: n.step * (PPQ / 4), pad, velocity: n.velocity, gate: Math.max(1, n.lengthSteps) * (PPQ / 4) });
  }
  return { pattern: buildPattern(ns, bars), dropped };
}

export async function generateWithClaude(prompt: string, ctx: ProjectContext, bars?: number): Promise<{ pattern: Pattern; explanation: string; dropped: number }> {
  const g = await askStructured({
    system: SYSTEM,
    user: `${contextText(ctx)}\nRequest: ${prompt}${bars ? `\nLength: ${bars} bars.` : ""}`,
    schema: GenSchema,
    effort: "medium",
  });
  const named = ctx.padNames.map((n, i) => (n.trim() ? i : -1)).filter((i) => i >= 0);
  const allowed = new Set(named.length ? named : Array.from({ length: 16 }, (_, i) => i));
  const { pattern, dropped } = toPattern(bars ? { ...g, bars } : g, allowed);
  return { pattern, explanation: g.explanation, dropped };
}

/** Bjorklund-style even distribution of `pulses` hits over `steps`. */
export function euclid(pulses: number, steps: number, rotate = 0): boolean[] {
  const base = Array.from({ length: steps }, (_, i) => Math.floor((i * pulses) / steps) !== Math.floor(((i - 1) * pulses) / steps));
  const r = ((rotate % steps) + steps) % steps;
  return base.map((_, i) => base[(i + r) % steps]!);
}

/** Spec like "A1:5,A2:2:4,A3:11" (pad:pulses[:rotation]) over 16 steps per bar. */
export function euclidPattern(spec: string, bars = 1): Pattern {
  const ns: Array<{ tick: number; pad: number; velocity: number }> = [];
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [label, pulses, rot] = part.split(":");
    const pad = parsePadLabel(label!);
    const p = Number(pulses);
    if (!Number.isInteger(p) || p < 0 || p > 16) throw new Error(`bad pulse count in "${part}"`);
    const hits = euclid(p, 16, Number(rot ?? 0));
    for (let b = 0; b < bars; b++) hits.forEach((on, s) => { if (on) ns.push({ tick: (b * 16 + s) * (PPQ / 4), pad, velocity: s % 4 === 0 ? 120 : 90 }); });
  }
  return buildPattern(ns, bars);
}
