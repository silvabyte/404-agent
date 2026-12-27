/** Optional LLM coaching on top of the rule-based coach: periodic short tips and a post-session review. */
import { z } from "zod";
import { askStructured } from "../agent/claude";
import { renderGrid } from "../formats/grid";
import { padLabel } from "../formats/pads";
import { transcribe } from "./analysis";
import type { Coach, Snapshot } from "./coach";

export const DOOMOS_SHORTCUTS = [
  "REMAIN + SUB PAD enters DOOM OS, EXIT leaves it",
  "PATTERN SELECT starts/stops; SHIFT + PATTERN SELECT undo; REMAIN + PATTERN SELECT redo",
  "SHIFT + pad 1 toggles FIXED VELOCITY; SHIFT + pad 9 cycles the metronome (ON, RECPLAY, OFF)",
  "PATTERN EDIT opens the pattern tools: quantize, swing, shift, double, halve, reverse, humanise, transpose",
  "RESAMPLE bounces the selected track in place",
];

const SYSTEM = `You are a warm, sharp music teacher coaching someone live while they finger-drum on a Roland SP-404MKII sampler.
You get measured data about their last few bars (timing offsets against a 16th grid, swing, velocities, repetition) and a transcription grid.
Give ONE short, concrete tip they can apply in the next 30 seconds while still playing. Plain words, no jargon dumps, no praise padding.
Only mention device button shortcuts that appear in the provided shortcut list; otherwise describe what to do musically.
Never claim to have heard the audio: you only see pad hits.`;

const TipSchema = z.object({
  tip: z.string().describe("One or two sentences, under 220 characters"),
  drill: z.string().nullable().describe("Optional 30-60 second exercise, one sentence"),
  focus: z.enum(["timing", "dynamics", "groove", "arrangement", "sound-choice", "encouragement"]),
});
export type LlmTip = z.infer<typeof TipSchema>;

export function context(coach: Coach, s: Snapshot): string {
  const used = [...new Set(s.windowHits.map((h) => h.pad))];
  const named = coach.opts.padNames.map((n, i) => (n.trim() ? `${padLabel(i)}=${n.trim()}` : "")).filter(Boolean);
  let grid = "(not enough hits for a transcription)";
  if (s.timing && s.windowHits.length >= 6) grid = renderGrid(transcribe(s.windowHits, s.timing.bpm, s.timing.phase, 0, coach.firstHitAt), coach.opts.padNames);
  return JSON.stringify(
    {
      firmware: coach.opts.firmware,
      shortcuts: coach.opts.firmware === "doomos" ? DOOMOS_SHORTCUTS : [],
      tempo: s.bpm,
      hitsInWindow: s.windowHits.length,
      timing: s.timing && {
        meanOffsetMs: Math.round(s.timing.meanOffsetMs),
        jitterMs: Math.round(s.timing.jitterMs),
        swingPercent: s.timing.swingPercent,
        perPad: s.timing.perPad.slice(0, 8).map((p) => ({ pad: coach.name(p.pad), n: p.n, meanOffsetMs: Math.round(p.meanOffsetMs) })),
      },
      dynamics: s.dynamics && {
        mean: Math.round(s.dynamics.mean),
        spread: Math.round(s.dynamics.spread),
        allSame: s.dynamics.allSame,
        perPad: s.dynamics.perPad.map((p) => ({ pad: coach.name(p.pad), mean: Math.round(p.mean), spread: Math.round(p.spread) })),
      },
      repetition: s.repetition,
      padsUsed: used.map((p) => coach.name(p)),
      padNames: named,
      inputSources: s.sources,
    },
    null,
    1,
  ) + "\n\nTranscription of the window (16th grid):\n" + grid;
}

export async function llmTip(coach: Coach, s: Snapshot): Promise<LlmTip> {
  return askStructured({ system: SYSTEM, user: context(coach, s), schema: TipSchema, effort: "low", maxTokens: 4000 });
}

const ReviewSchema = z.object({
  summary: z.string().describe("3-5 sentences on how the session went"),
  strengths: z.array(z.string()).max(4),
  workOn: z.array(z.string()).max(4),
  nextSessionPlan: z.array(z.string()).max(5).describe("Concrete steps for the next practice session"),
});
export type Review = z.infer<typeof ReviewSchema>;

export async function llmReview(coach: Coach, s: Snapshot, durationMin: number): Promise<Review> {
  return askStructured({
    system: SYSTEM.replace("Give ONE short, concrete tip they can apply in the next 30 seconds while still playing.", "Write a short post-session review."),
    user: `Session length: ${durationMin.toFixed(1)} min, ${coach.all.length} hits.\n` + context(coach, s),
    schema: ReviewSchema,
    effort: "medium",
  });
}
