/**
 * DOOM OS's 20 instruments: what they are, what their settings do, and in which units. This describes them in our own words, from
 * studying DOOM OS 0.7.4 for interoperability. The notes they play were measured. None of its presets are here: the sounds
 * in sounds.ts are our own.
 */
import type { InstrumentType } from "../formats/bindings";
import { hzNote, noteName, noteNumber } from "../formats/notes";
import type { InstrumentSettings } from "./unit";

/** How a setting's stored number and what people say relate. */
type Unit =
  | { is: "amount"; max: number }
  | { is: "count"; from: number; max: number }
  | { is: "semitones"; max: number }
  /** Doubles every `per`. */
  | { is: "ms" | "Hz"; from: number; per: number; max: number }
  | { is: "msLinear"; from: number; each: number; max: number }
  /** `from` is the MIDI note at 0 (60 = middle C, C4). */
  | { is: "note"; from: number; perSemitone: number; max: number }
  | { is: "octave" }
  | { is: "choice"; of: string[] }
  | { is: "gain" };

export interface Setting { id: string; what: string; unit: Unit }

export interface Instrument {
  type: InstrumentType;
  name: string;
  /** Other things people call it. */
  also: string[];
  what: string;
  settings: Setting[];
}

const amount = (id: string, what: string, max = 127): Setting => ({ id, what, unit: { is: "amount", max } });
const semitones = (id: string, what: string, max: number): Setting => ({ id, what, unit: { is: "semitones", max } });
const ms = (id: string, what: string, from: number, per: number, max = 127): Setting => ({ id, what, unit: { is: "ms", from, per, max } });
const hz = (id: string, what: string, from: number, per: number, max = 127): Setting => ({ id, what, unit: { is: "Hz", from, per, max } });
const steps = (id: string, what: string, from: number, each: number, max: number): Setting => ({ id, what, unit: { is: "msLinear", from, each, max } });
/** In cents. */
const tune = (from: number, max = 2400): Setting => ({ id: "tune", what: "pitch", unit: { is: "note", from, perSemitone: 100, max } });
const choice = (id: string, what: string, of: string): Setting => ({ id, what, unit: { is: "choice", of: of.split(" ") } });
const octave: Setting = { id: "octave", what: "the octave of its own note, C", unit: { is: "octave" } };
const gain: Setting = { id: "gain", what: "output level", unit: { is: "gain" } };

/** Settings in the order DOOM OS stores them. */
export const INSTRUMENTS: Instrument[] = [
  { type: "KICK", name: "Kick", also: ["kick synth", "bass drum"], what: "a kick made of a click and a sine that drops in pitch", settings: [
    amount("click", "level of the click"), hz("clickTone", "brightness of the click", 200, 19), semitones("bend", "how far the pitch drops", 48), ms("bendTime", "how long the drop takes", 3, 20), tune(23), ms("decay", "length", 30, 16), amount("drive", "distortion"), gain] },
  { type: "BASS", name: "Bass", also: ["808 bass", "sub bass", "sub"], what: "a sub bass, from clean to driven", settings: [
    { id: "tune", what: "its own note", unit: { is: "note", from: 12, perSemitone: 1, max: 60 } }, ms("decay", "length", 30, 16), amount("drive", "distortion"), semitones("punch", "pitch drop at the start", 24), ms("punchTime", "how long that drop takes", 3, 20), amount("click", "click at the start"), gain] },
  { type: "HATS", name: "Hats", also: ["hi-hat synth", "hihat", "hi hat", "cymbal synth"], what: "hats and cymbals from metal tones and noise", settings: [
    tune(31.8, 4800), hz("tone", "filter: higher is thinner", 2000, 24, 72), amount("noise", "metal at 0, noise at 127"), ms("decay", "length: short is closed, long is open", 10, 16), gain] },
  { type: "SNAR", name: "Snare", also: ["snare synth"], what: "a snare of a tuned body and noise", settings: [
    tune(41, 3600), ms("bodyDecay", "length of the body", 10, 16), amount("snap", "level of the noise"), hz("tone", "brightness of the noise", 1000, 32), ms("decay", "length of the noise", 10, 16), gain] },
  { type: "CLAP", name: "Clap", also: ["clap synth"], what: "a hand clap of noise bursts", settings: [
    hz("tone", "brightness", 400, 24, 80), steps("spread", "time between the hands", 1, 1, 39), { id: "hands", what: "how many", unit: { is: "count", from: 1, max: 5 } }, amount("tail", "level of the tail"), ms("decay", "length of the tail", 10, 16), gain] },
  { type: "FMOP", name: "FM", also: ["fm synth", "fm operator", "two operator fm", "dx"], what: "a two-operator FM synth: electric pianos, bells, basses, brass", settings: [
    octave, choice("ratio", "the modulator's pitch against the note: whole numbers sound tuned, high ones like bells", "0.5 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16"), amount("fine", "detunes the ratio, for clangs", 99), amount("amount", "how much FM: more is brighter"), ms("modDecay", "how fast the brightness fades", 10, 12), amount("feedback", "grit"), ms("attack", "fade in", 1, 14), ms("decay", "length", 10, 15), gain] },
  { type: "WAVE", name: "Wave", also: ["wave synth", "phase distortion", "pd synth", "cz"], what: "a phase distortion synth, like 80s digital keyboards: resonant sweeps, sync leads, glassy basses", settings: [
    choice("shape", "the waveform", "saw square resonant sync fold drive grit metal"), amount("amount", "how bent the wave is: more is brighter"), amount("sweep", "how much the brightness moves"), ms("sweepDecay", "how fast it moves", 10, 16), octave, hz("tone", "filter", 160, 18), ms("attack", "fade in", 1, 12), ms("decay", "length", 10, 16), gain] },
  { type: "MALT", name: "Mallet", also: ["mallet synth", "bell synth", "marimba", "vibes"], what: "struck bars, bells and plucked strings", settings: [
    choice("material", "what is struck", "wood metal glass tine steel bell string block"), octave, amount("detune", "beating between two bars"), hz("hardness", "how hard the mallet is", 200, 19), amount("brightness", "overtones"), amount("strike", "noise of the strike"), ms("decay", "ring", 20, 17), amount("damp", "how fast the overtones die"), gain] },
  { type: "PERC", name: "Perc", also: ["percussion synth", "percussion"], what: "congas, woodblocks, bells, shakers: two tones and noise", settings: [
    choice("shape", "the tones' wave", "sine triangle square"), hz("tune", "pitch", 55, 120, 750), semitones("ratio", "the second tone above the first", 36), semitones("bend", "pitch drop at the start", 24), ms("decay", "length of the tones", 10, 16), amount("noise", "tones at 0, noise at 127"), ms("noiseDecay", "length of the noise", 10, 16), hz("noiseTone", "brightness of the noise", 250, 24, 144), gain] },
  { type: "SYNT", name: "Poly", also: ["poly synth", "synth", "analog synth", "subtractive synth", "lead synth"], what: "a classic subtractive synth: one or two waves through a resonant filter with an envelope", settings: [
    choice("shape", "the waveform", "saw square pulse triangle two-saws"), octave, amount("width", "pulse width, or detune of the two saws"), hz("cutoff", "filter", 20, 13), amount("resonance", "filter resonance"), semitones("envelope", "how far the filter opens on each note", 96), ms("attack", "fade in", 1, 12), ms("decay", "length", 25, 19), gain] },
  { type: "BD08", name: "808 Kick", also: ["kick8", "tr-808 kick", "808 bass drum", "bd08"], what: "an 808 kick: a round, long boom", settings: [
    tune(24), hz("tone", "brightness of the click", 305, 24, 110), ms("decay", "length", 103.616, 16, 105), amount("accent", "punch"), gain] },
  { type: "BD09", name: "909 Kick", also: ["kick9", "tr-909 kick", "909 bass drum", "bd09"], what: "a 909 kick: tight, with a hard attack", settings: [
    tune(23), ms("bendTime", "how long the pitch drop takes", 47.016, 24, 99), semitones("bend", "how far the pitch drops", 36), amount("attack", "level of the click"), ms("decay", "length", 41.646, 16, 86), gain] },
  { type: "SD08", name: "808 Snare", also: ["snare8", "snar8", "tr-808 snare", "sd08"], what: "an 808 snare: two tones and a snappy noise", settings: [
    tune(41, 3600), amount("tone", "low tone at 0, high tone at 127"), amount("snap", "level of the noise"), ms("bodyDecay", "length of the tones", 12.898, 16), ms("decay", "length of the noise", 33.309, 24), gain] },
  { type: "SD09", name: "909 Snare", also: ["snare9", "snar9", "tr-909 snare", "sd09"], what: "a 909 snare: bright and hard", settings: [
    tune(41, 3600), steps("body", "length of the drum", 52.519, 1.123, 127), amount("snap", "level of the noise"), ms("decay", "length of the noise", 10.452, 16), gain] },
  { type: "CP08", name: "808/909 Clap", also: ["808 clap", "909 clap", "claps", "cp08"], what: "the 808's or the 909's clap", settings: [
    choice("model", "which machine", "808 909"), hz("tone", "brightness", 394, 24, 80), steps("spread", "time between the hands", 1, 1, 39), steps("roomTime", "when the room comes in", 0, 1, 100), amount("snap", "level of the hands"), amount("room", "level of the room"), ms("decay", "length of the room", 92.6, 16, 100), gain] },
  { type: "TM08", name: "808 Tom", also: ["tom8", "808 conga", "tr-808 tom", "tm08"], what: "808 toms and congas", settings: [
    tune(23, 6000), ms("decay", "length", 10, 20), amount("strike", "pitch drop at the start"), amount("click", "click at the start"), amount("noise", "level of the noise: toms have some, congas none"), ms("noiseDecay", "length of the noise", 10, 20), hz("noiseTone", "brightness of the noise", 100, 24), gain] },
  { type: "TM09", name: "909 Tom", also: ["tom9", "tr-909 tom", "tm09"], what: "909 toms", settings: [
    choice("drum", "which tom", "low mid high"), { id: "tune", what: "pitch (the low tom sounds an octave lower)", unit: { is: "note", from: 23, perSemitone: 100, max: 4800 } }, ms("decay", "length", 20, 16), semitones("bend", "how far the pitch drops", 36), amount("noise", "level of the noise"), gain] },
  { type: "RS08", name: "Rim and Claves", also: ["rimshot", "rim", "808 rim", "909 rim", "claves", "rs08"], what: "808 and 909 rimshots, and claves", settings: [
    choice("model", "which sound", "808 claves 909"), hz("tune", "pitch", 55, 1200, 9000), ms("ring", "how long it rings", 1, 16, 128), ms("decay", "length", 1, 16, 176), hz("tone", "brightness", 37, 24, 168), gain] },
  { type: "CB08", name: "808 Cowbell", also: ["cowbell", "tr-808 cowbell", "cb08"], what: "the 808's cowbell", settings: [
    tune(48.55, 3460), hz("tone", "brightness", 216, 24, 96), ms("decay", "length", 10, 16), gain] },
  { type: "MA08", name: "808 Maracas", also: ["maracas", "rasp", "shaker", "tr-808 maracas", "ma08"], what: "the 808's maracas, and shakers", settings: [
    hz("tone", "filter: higher is thinner", 2593, 24, 72), ms("attack", "fade in: longer is more of a shake", 1.939, 16), ms("decay", "length", 3.723, 16), gain] },
];

const BY_TYPE = new Map(INSTRUMENTS.map((i) => [i.type, i]));
export const instrumentOf = (type: InstrumentType): Instrument => BY_TYPE.get(type)!;

// ---------------------------------------------------------------- stored numbers and what people say

const OCTAVES = [2, 3, 4, 5];
const maxOf = (u: Unit) => (u.is === "choice" ? u.of.length - 1 : u.is === "octave" ? OCTAVES.length - 1 : u.is === "gain" ? 24 : u.max);

/** Any setting's value as people say it. */
export type Value = number | string;

function show(u: Unit, v: number): Value {
  switch (u.is) {
    case "amount": case "semitones": return v;
    case "count": return u.from + v;
    case "ms": case "Hz": return tidy(u.from * 2 ** (v / u.per));
    case "msLinear": return tidy(u.from + u.each * v);
    case "note": return noteName(u.from + v / u.perSemitone);
    case "octave": return OCTAVES[v]!;
    case "choice": return u.of[v]!;
    case "gain": return v - 12;
  }
}
const tidy = (x: number) => (x >= 100 ? Math.round(x) : Math.round(x * 10) / 10);

function range(u: Unit): string {
  switch (u.is) {
    case "amount": return `0-${u.max}`;
    case "semitones": return `0-${u.max} semitones`;
    case "count": return `${u.from}-${u.from + u.max}`;
    case "msLinear": case "ms": return `${show(u, 0)}-${show(u, u.max)} ms`;
    case "Hz": return `${show(u, 0)}-${show(u, u.max)} Hz`;
    case "note": return `${show(u, 0)}-${show(u, u.max)}, or Hz`;
    case "octave": return `${OCTAVES[0]}-${OCTAVES.at(-1)}`;
    case "choice": return u.of.join(", ");
    case "gain": return "-12 to 12 dB";
  }
}

/** What someone gave for a setting, as DOOM OS stores it. */
function store(at: string, u: Unit, given: unknown): number {
  const bad = () => new Error(`${at} is ${range(u)}, not ${JSON.stringify(given)}`);
  const number = typeof given === "number" ? given : typeof given === "string" && given.trim() !== "" ? Number(given) : NaN;
  if (u.is === "choice") {
    const i = u.of.indexOf(String(given).trim().toLowerCase());
    if (i < 0) throw bad();
    return i;
  }
  if (u.is === "note") {
    const midi = typeof given === "string" ? noteNumber(given) ?? (number > 0 ? hzNote(number) : null) : number > 0 ? hzNote(number) : null;
    if (midi === null) throw bad();
    return inRange((midi - u.from) * u.perSemitone);
  }
  if (!Number.isFinite(number)) throw bad();
  switch (u.is) {
    case "octave": { const i = OCTAVES.indexOf(number); if (i < 0) throw bad(); return i; }
    case "ms": case "Hz": if (number <= 0) throw bad(); return inRange(u.per * Math.log2(number / u.from), 0.5);
    case "msLinear": return inRange((number - u.from) / u.each, 0.5);
    case "count": return inRange(number - u.from);
    case "gain": return inRange(number + 12);
    default: return inRange(number);
  }
  /** `slack` in steps: the ends of a range are given rounded. */
  function inRange(v: number, slack = 0): number {
    const n = Math.round(v);
    if (n < 0 - slack * 2 || n > maxOf(u) + slack * 2) throw bad();
    return Math.max(0, Math.min(maxOf(u), n));
  }
}

/** Settings as people say them. */
export type Values = Record<string, unknown>;

/** Put `values` over `base` (stored numbers). Fails with what the instrument does have. */
export function withValues(type: InstrumentType, base: number[], values: Values): number[] {
  const { settings, name } = instrumentOf(type), out = base.slice();
  for (const [id, given] of Object.entries(values)) {
    const i = settings.findIndex((s) => s.id.toLowerCase() === id.toLowerCase());
    if (i < 0) throw new Error(`${name} has no setting "${id}". It has ${settings.map((s) => `${s.id} (${range(s.unit)})`).join("; ")}`);
    out[i] = store(`${name}'s ${settings[i]!.id}`, settings[i]!.unit, given);
  }
  return out;
}

/** Stored numbers as people say them. */
export const describeValues = (type: InstrumentType, stored: number[]): Record<string, Value> =>
  Object.fromEntries(instrumentOf(type).settings.map((s, i) => [s.id, show(s.unit, Math.min(stored[i] ?? 0, maxOf(s.unit)))]));

/** One setting as people say it. */
export const valueOf = (type: InstrumentType, stored: number[], id: string): Value | undefined => describeValues(type, stored)[id];

/** The instrument on a pad, as tools show it. */
export function describeInstrumentOn(i: InstrumentSettings) {
  const root = rootNote(i.type, i.settings);
  return { name: instrumentOf(i.type).name, ...(root === null ? {} : { note: noteName(root) }), settings: describeValues(i.type, i.settings) };
}

export const describeInstrument = (i: Instrument) => ({ name: i.name, what: i.what, settings: Object.fromEntries(i.settings.map((s) => [s.id, `${s.what}: ${range(s.unit)}`])) });

/** The note a pad with this instrument plays unpitched, as a MIDI note, for the ones that hold a note. */
export function rootNote(type: InstrumentType, stored: number[]): number | null {
  const { settings } = instrumentOf(type);
  const i = settings.findIndex((s) => s.unit.is === "octave" || s.unit.is === "note"), u = settings[i]?.unit, v = stored[i] ?? 0;
  // A hat's or a snare's pitch isn't a note anyone would play.
  if (!u || ["HATS", "SNAR", "SD08", "SD09"].includes(type)) return null;
  if (u.is === "octave") return (OCTAVES[v]! + 1) * 12;
  if (u.is !== "note") return null;
  return u.from + v / u.perSemitone - (type === "TM09" && stored[0] === 0 ? 12 : 0);
}
