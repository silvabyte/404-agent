/**
 * Effect numbers for MIDI CC 83, per target, and the names of each effect's CTRL 1-3 knobs.
 *
 * Numbers: Roland SP-404MKII Reference Manual 5.50, "Control change messages and corresponding
 * effects", pp. 157-160 (the same tables are in the v4 and v5 manuals; v3 lacks DJFX Delay, which
 * was added at the end of each list). 0 is OFF. On BUS 1/2, 1-5 are Direct FX 1-5: whatever effect
 * is assigned to the five effect buttons (EFX SET > DIRECT).
 *
 * CTRL 1-3 names: DM-404 core/fx/fxparams.h (firmware 5.52); they match the first three
 * parameters of each effect in the manual's MFX List. No source names CTRL 4-6 (CC 80-82).
 */
import type { FxTarget } from "../history/unit";

const BUS12 = [
  "OFF", "Direct FX1", "Direct FX2", "Direct FX3", "Direct FX4", "Direct FX5", "Scatter", "Downer", "Ha-Dou", "Ko-Da-Ma",
  "Zan-Zou", "To-Gu-Ro", "SBF", "Stopper", "Tape Echo", "TimeCtrlDly", "Super Filter", "WrmSaturator", "303 VinylSim",
  "404 VinylSim", "Cassette Sim", "Lo-fi", "Reverb", "Chorus", "JUNO Chorus", "Flanger", "Phaser", "Wah", "Slicer",
  "Tremolo/Pan", "Chromatic PS", "Hyper-Reso", "Ring Mod", "Crusher", "Overdrive", "Distortion", "Equalizer", "Compressor",
  "SX Reverb", "SX Delay", "Cloud Delay", "Back Spin", "DJFX Delay",
];

const BUS34 = [
  "OFF", "303 VinylSim", "404 VinylSim", "Cassette Sim", "Lo-fi", "Downer", "Compressor", "Equalizer", "Isolator",
  "Super Filter", "Filter+Drive", "WrmSaturator", "Overdrive", "Distortion", "Crusher", "Ring Mod", "SBF", "Resonator",
  "Hyper-Reso", "Chromatic PS", "Reverb", "Ha-Dou", "Zan-Zou", "Sync Delay", "TimeCtrlDly", "Ko-Da-Ma", "Tape Echo", "Chorus",
  "JUNO Chorus", "Flanger", "Phaser", "Wah", "Slicer", "Tremolo/Pan", "To-Gu-Ro", "DJFX Looper", "Scatter", "SX Reverb",
  "SX Delay", "Cloud Delay", "DJFX Delay",
];

const INPUT = [
  "OFF", "Auto Pitch", "Vocoder", "Harmony", "Gt Amp Sim", "Chorus", "JUNO Chorus", "Reverb", "TimeCtrlDly", "Chromatic PS",
  "Downer", "WrmSaturator", "303 VinylSim", "404 VinylSim", "Cassette Sim", "Lo-fi", "Equalizer", "Compressor",
];

export const EFFECTS: Record<FxTarget, readonly string[]> = { bus1: BUS12, bus2: BUS12, bus3: BUS34, bus4: BUS34, input: INPUT };

export const CTRL_NAMES: Record<string, readonly [string, string, string]> = {
  "303 VinylSim": ["COMP", "NOISE", "WOW FLUT"],
  "404 VinylSim": ["FREQUENCY", "NOISE", "WOW FLUT"],
  "Auto Pitch": ["PITCH", "FORMANT", "BALANCE"],
  "Back Spin": ["LENGTH", "SPEED", "BACK SW"],
  "Cassette Sim": ["TONE", "HISS", "AGE"],
  "Chorus": ["DEPTH", "RATE", "BALANCE"],
  "Chromatic PS": ["PITCH1", "PITCH2", "BALANCE"],
  "Cloud Delay": ["WINDOW", "PITCH", "BALANCE"],
  "Compressor": ["SUSTAIN", "ATTACK", "RATIO"],
  "Crusher": ["FILTER", "RATE", "BALANCE"],
  "DJFX Delay": ["LENGTH", "TIME", "LOOP SW"],
  "DJFX Looper": ["LENGTH", "SPEED", "LOOP SW"],
  "Distortion": ["DRIVE", "TONE", "BALANCE"],
  "Downer": ["DEPTH", "RATE", "FILTER"],
  "Equalizer": ["LOW GAIN", "MID GAIN", "HIGH GAIN"],
  "Filter+Drive": ["CUTOFF", "RESONANCE", "DRIVE"],
  "Flanger": ["DEPTH", "RATE", "MANUAL"],
  "Gt Amp Sim": ["AMP TYPE", "DRIVE", "LEVEL"],
  "Ha-Dou": ["MOD DEPTH", "TIME", "LEVEL"],
  "Harmony": ["PITCH", "FORMANT", "BALANCE"],
  "Hyper-Reso": ["NOTE", "SPREAD", "CHARACTER"],
  "Isolator": ["LOW", "MID", "HIGH"],
  "JUNO Chorus": ["MODE", "NOISE", "BALANCE"],
  "Ko-Da-Ma": ["TIME", "FEEDBACK", "SEND"],
  "Lo-fi": ["PRE FILT", "LOFI TYPE", "TONE"],
  "Overdrive": ["DRIVE", "TONE", "BALANCE"],
  "Phaser": ["DEPTH", "RATE", "MANUAL"],
  "Resonator": ["ROOT", "BRIGHT", "FEEDBACK"],
  "Reverb": ["TYPE", "TIME", "LEVEL"],
  "Ring Mod": ["FREQUENCY", "SENS", "BALANCE"],
  "SBF": ["INTERVAL", "WIDTH", "BALANCE"],
  "SX Delay": ["TIME", "FEEDBACK", "BALANCE"],
  "SX Reverb": ["TIME", "TONE", "BALANCE"],
  "Scatter": ["TYPE", "DEPTH", "SCATTER"],
  "Slicer": ["PATTERN", "SPEED", "DEPTH"],
  "Stopper": ["DEPTH", "RATE", "RESONANCE"],
  "Super Filter": ["CUTOFF", "RESONANCE", "FLT TYPE"],
  "Sync Delay": ["TIME", "FEEDBACK", "LEVEL"],
  "Tape Echo": ["TIME", "FEEDBACK", "LEVEL"],
  "TimeCtrlDly": ["TIME", "FEEDBACK", "LEVEL"],
  "To-Gu-Ro": ["DEPTH", "RATE", "RESONANCE"],
  "Tremolo/Pan": ["DEPTH", "RATE", "TYPE"],
  "Vocoder": ["NOTE", "FORMANT", "TONE"],
  "Wah": ["PEAK", "RATE", "MANUAL"],
  "WrmSaturator": ["DRIVE", "EQ LOW", "EQ HIGH"],
  "Zan-Zou": ["TIME", "FEEDBACK", "HF DAMP"],
};

/** Loose form for matching: "sx reverb", "SX-Reverb" and "SXReverb" all match "SX Reverb". */
const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The CC 83 value for an effect name (or a number given as text) on a target. Throws with the valid names. */
export function effectNumber(target: FxTarget, effect: string | number): number {
  const list = EFFECTS[target];
  const s = String(effect).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= list.length) throw new RangeError(`${target} has effects 0-${list.length - 1}; ${n} is unused`);
    return n;
  }
  const want = loose(s);
  const i = want === "off" || want === "none" ? 0 : list.findIndex((n) => loose(n) === want);
  if (i < 0) {
    const elsewhere = (Object.keys(EFFECTS) as FxTarget[]).filter((t) => EFFECTS[t].some((n) => loose(n) === want));
    const hint = elsewhere.length ? ` It's available on ${elsewhere.join(", ")}.` : "";
    throw new RangeError(`no effect "${s}" on ${target}.${hint} Use list_effects to see ${target}'s effects.`);
  }
  return i;
}

export const effectName = (target: FxTarget, n: number): string | undefined => EFFECTS[target][n];

/** What CTRL 1-3 do for an effect, when known. */
export const ctrlNames = (name: string | undefined) => (name ? CTRL_NAMES[name] : undefined);
