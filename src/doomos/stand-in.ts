/**
 * The sample that goes under an instrument. DOOM OS plays the instrument itself, live, but a pad needs a sample for an
 * instrument to belong to. This is a plain sound of our own, about as long and as high, for when DOOM OS isn't running.
 */
import { renderSynth, type SynthSpec } from "../audio/synth";
import type { Pcm } from "../audio/pcm";
import { noteHz } from "../formats/notes";
import { instrumentOf, rootNote, valueOf } from "./instruments";
import type { InstrumentSettings } from "./unit";

const MAX_SECONDS = 4, MIN_SECONDS = 0.1;

export function standIn({ type, settings }: InstrumentSettings): Pcm {
  const ms = (id: string) => (instrumentOf(type).settings.some((s) => s.id === id) ? Number(valueOf(type, settings, id)) : 0);
  const attackMs = ms("attack") > 1 && type !== "BD09" ? ms("attack") : 1, decayMs = Math.max(20, ms("decay"), ms("bodyDecay"));
  const root = rootNote(type, settings);
  const tone = root === null ? 180 : noteHz(root);
  const env = { attackMs, decayMs: decayMs / 3 };
  const layers: SynthSpec["layers"] = /^(HATS|CLAP|CP08|MA08)$/.test(type) ? [{ wave: "noise", highpassHz: type === "HATS" ? 7000 : 1200, ...env }]
    : /^(SNAR|SD08|SD09)$/.test(type) ? [{ wave: "triangle", freq: tone, ...env, decayMs: 40 }, { wave: "noise", gain: 0.6, highpassHz: 1500, ...env }]
    : /^(KICK|BD08|BD09|TM08|TM09)$/.test(type) ? [{ wave: "sine", freq: tone * 3, freqEnd: tone, sweepMs: 40, ...env }]
    : /^(WAVE|SYNT)$/.test(type) ? [{ wave: "saw", freq: tone, lowpassHz: 2500, ...env }]
    : [{ wave: "sine", freq: tone, ...env }, { wave: "sine", freq: tone * 2, gain: 0.25, ...env }];
  return renderSynth({ seconds: Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, (attackMs + 2 * decayMs) / 1000)), layers, peakDb: -3 });
}
