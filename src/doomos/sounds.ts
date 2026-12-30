/**
 * Named sounds for DOOM OS's instruments, and kits made from them. The settings are 404-agent's own: DOOM OS's presets and
 * kits aren't in here. `tags` are what find_sounds goes by (catalog/search.ts).
 */
import { INSTRUMENT_TYPES, type InstrumentType } from "../formats/bindings";
import { INSTRUMENTS, instrumentOf, withValues, type Instrument, type Values } from "./instruments";

export interface Sound { name: string; type: InstrumentType; role: string; tags: string; values: Values }

const s = (type: InstrumentType, name: string, role: string, tags: string, values: Values): Sound => ({ name, type, role, tags, values });

/** The first one of an instrument is what you get when you only name the instrument. */
export const SOUNDS: Sound[] = [
  s("KICK", "punch kick", "kick", "tight hard electronic house techno pop new-wave", { click: 45, clickTone: 1800, bend: 26, bendTime: 32, tune: "G1", decay: 260, drive: 18 }),
  s("KICK", "deep kick", "kick", "deep round soft house ambient dub", { click: 10, clickTone: 900, bend: 14, bendTime: 45, tune: "F1", decay: 520, drive: 0 }),
  s("KICK", "gated kick", "kick", "short tight 80s new-wave synth-pop post-punk", { click: 70, clickTone: 2600, bend: 20, bendTime: 18, tune: "A1", decay: 150, drive: 30 }),
  s("KICK", "dirty kick", "kick", "distorted hard industrial techno electro", { click: 55, clickTone: 3000, bend: 30, bendTime: 28, tune: "F1", decay: 340, drive: 85 }),
  s("KICK", "dusty kick", "kick", "warm short boom-bap lo-fi hip-hop", { click: 25, clickTone: 700, bend: 17, bendTime: 24, tune: "A1", decay: 190, drive: 40 }),

  s("BASS", "sub bass", "bass", "deep clean sub trap hip-hop dub house", { tune: "F1", decay: 1100, drive: 12, punch: 6, punchTime: 18, click: 8 }),
  s("BASS", "808 slide bass", "bass", "long driven 808 trap hip-hop drill", { tune: "F1", decay: 2200, drive: 55, punch: 12, punchTime: 30, click: 25 }),
  s("BASS", "short bass", "bass", "tight plucked punchy electro house funk new-wave", { tune: "F1", decay: 280, drive: 45, punch: 12, punchTime: 10, click: 40 }),

  s("HATS", "closed hat", "closed hat", "tight crisp house techno pop", { tune: "G3", tone: 7000, noise: 45, decay: 45 }),
  s("HATS", "open hat", "open hat", "crisp house techno disco pop", { tune: "G3", tone: 6500, noise: 45, decay: 420 }),
  s("HATS", "metal hat", "closed hat", "metallic thin electro new-wave synth-pop industrial 80s", { tune: "D4", tone: 8500, noise: 12, decay: 38 }),
  s("HATS", "soft hat", "closed hat", "soft dark boom-bap lo-fi hip-hop", { tune: "C3", tone: 4200, noise: 80, decay: 55 }),
  s("HATS", "crash", "crash", "long bright any", { tune: "E3", tone: 4500, noise: 62, decay: 1500 }),
  s("HATS", "ride", "ride", "long metallic any", { tune: "A3", tone: 6000, noise: 22, decay: 1100 }),

  s("SNAR", "tight snare", "snare", "crisp electronic house pop", { tune: "G3", bodyDecay: 90, snap: 85, tone: 4500, decay: 140 }),
  s("SNAR", "gated snare", "snare", "big wide 80s new-wave synth-pop post-punk", { tune: "D3", bodyDecay: 170, snap: 110, tone: 3600, decay: 330 }),
  s("SNAR", "dusty snare", "snare", "warm dark boom-bap lo-fi hip-hop", { tune: "E3", bodyDecay: 110, snap: 75, tone: 2300, decay: 120 }),
  s("SNAR", "brush", "snare", "soft quiet lo-fi jazz ambient", { tune: "G3", bodyDecay: 25, snap: 60, tone: 3000, decay: 190, gain: -4 }),

  s("CLAP", "hand clap", "clap", "bright house pop disco electro", { tone: 1500, spread: 11, hands: 3, tail: 75, decay: 190 }),
  s("CLAP", "wide clap", "clap", "big loose trap hip-hop new-wave 80s", { tone: 1200, spread: 17, hands: 4, tail: 95, decay: 380 }),
  s("CLAP", "finger snap", "snap", "short dry trap rnb lo-fi", { tone: 2600, spread: 5, hands: 2, tail: 20, decay: 45 }),

  s("FMOP", "fm keys", "keys", "electric-piano mellow glassy 80s synth-pop rnb lo-fi city-pop ballad", { octave: 3, ratio: 1, amount: 38, modDecay: 320, feedback: 0, attack: 1, decay: 1500 }),
  s("FMOP", "fm bass", "bass", "punchy digital 80s new-wave synth-pop electro house", { octave: 2, ratio: 1, amount: 72, modDecay: 140, feedback: 30, attack: 1, decay: 480 }),
  s("FMOP", "fm bell", "bell", "glassy bright 80s synth-pop ambient", { octave: 4, ratio: 7, amount: 42, modDecay: 900, feedback: 0, attack: 1, decay: 2400 }),
  s("FMOP", "fm brass", "brass", "bold 80s new-wave synth-pop funk", { octave: 3, ratio: 1, amount: 68, modDecay: 700, feedback: 45, attack: 28, decay: 900 }),
  s("FMOP", "fm pluck", "pluck", "short bright house techno synth-pop", { octave: 3, ratio: 2, amount: 60, modDecay: 80, feedback: 10, attack: 1, decay: 260 }),
  s("FMOP", "fm clang", "fx", "metallic harsh industrial techno", { octave: 3, ratio: 5, fine: 37, amount: 105, modDecay: 420, feedback: 60, attack: 1, decay: 600 }),

  s("WAVE", "wave bass", "bass", "resonant rubbery 80s new-wave synth-pop electro italo", { shape: "resonant", amount: 40, sweep: 70, sweepDecay: 170, octave: 2, tone: 3500, attack: 1, decay: 420 }),
  s("WAVE", "wave lead", "lead", "sharp sync 80s new-wave synth-pop italo", { shape: "sync", amount: 55, sweep: 45, sweepDecay: 420, octave: 4, tone: 9000, attack: 4, decay: 900 }),
  s("WAVE", "wave pad", "pad", "soft wide slow ambient new-wave dream-pop 80s", { shape: "saw", amount: 38, sweep: 25, sweepDecay: 1600, octave: 3, tone: 2600, attack: 220, decay: 2400, gain: 11 }),
  s("WAVE", "wave brass", "brass", "bold 80s synth-pop funk", { shape: "saw", amount: 45, sweep: 65, sweepDecay: 380, octave: 3, tone: 6500, attack: 18, decay: 800 }),
  s("WAVE", "wave grit", "bass", "distorted harsh industrial techno electro", { shape: "grit", amount: 75, sweep: 50, sweepDecay: 240, octave: 2, tone: 5000, attack: 1, decay: 450 }),

  s("MALT", "marimba", "mallet", "woody warm afrobeat pop minimal", { material: "wood", octave: 3, detune: 0, hardness: 1800, brightness: 45, strike: 18, decay: 420, damp: 40 }),
  s("MALT", "vibes", "mallet", "metallic mellow jazz lo-fi boom-bap hip-hop", { material: "metal", octave: 4, detune: 12, hardness: 1500, brightness: 40, strike: 5, decay: 1800, damp: 20 }),
  s("MALT", "glass bell", "bell", "glassy bright ambient synth-pop trap", { material: "glass", octave: 4, detune: 8, hardness: 4500, brightness: 70, strike: 5, decay: 1700, damp: 10 }),
  s("MALT", "kalimba", "mallet", "tine warm lo-fi afrobeat", { material: "tine", octave: 4, detune: 0, hardness: 2200, brightness: 55, strike: 22, decay: 650, damp: 30 }),
  s("MALT", "string pluck", "pluck", "plucked guitar-like new-wave pop lo-fi", { material: "string", octave: 3, detune: 10, hardness: 3200, brightness: 80, strike: 10, decay: 700, damp: 25 }),

  s("PERC", "woodblock", "perc", "dry woody house disco latin", { shape: "sine", tune: 900, ratio: 7, bend: 3, decay: 60, noise: 5, noiseDecay: 12, noiseTone: 3000 }),
  s("PERC", "conga", "conga", "warm hand latin house disco afrobeat", { shape: "sine", tune: 210, ratio: 7, bend: 5, decay: 210, noise: 10, noiseDecay: 14, noiseTone: 2200 }),
  s("PERC", "bongo", "bongo", "short high hand latin house boom-bap", { shape: "sine", tune: 420, ratio: 7, bend: 4, decay: 110, noise: 12, noiseDecay: 10, noiseTone: 3000 }),
  s("PERC", "tambourine", "tambourine", "bright jingle disco pop soul motown", { shape: "square", tune: 3600, ratio: 9, bend: 0, decay: 70, noise: 100, noiseDecay: 150, noiseTone: 8500 }),
  s("PERC", "syn drum", "tom", "zap pew 80s disco new-wave synth-pop electro", { shape: "triangle", tune: 330, ratio: 12, bend: 24, decay: 320, noise: 12, noiseDecay: 60, noiseTone: 2500, gain: 5 }),

  s("SYNT", "poly keys", "keys", "warm analog 80s new-wave synth-pop house", { shape: "pulse", octave: 3, width: 40, cutoff: 1500, resonance: 25, envelope: 24, attack: 3, decay: 900 }),
  s("SYNT", "synth bass", "bass", "analog punchy 80s new-wave synth-pop house electro post-punk", { shape: "saw", octave: 2, width: 0, cutoff: 260, resonance: 45, envelope: 38, attack: 1, decay: 420 }),
  s("SYNT", "acid bass", "bass", "squelchy resonant acid house techno", { shape: "saw", octave: 2, width: 0, cutoff: 180, resonance: 105, envelope: 48, attack: 1, decay: 300 }),
  s("SYNT", "saw lead", "lead", "bright wide trance techno pop new-wave", { shape: "two-saws", octave: 4, width: 35, cutoff: 5200, resonance: 20, envelope: 12, attack: 4, decay: 900 }),
  s("SYNT", "warm pad", "pad", "slow wide soft analog ambient new-wave dream-pop house", { shape: "two-saws", octave: 3, width: 28, cutoff: 900, resonance: 15, envelope: 10, attack: 260, decay: 2600, gain: 12 }),
  s("SYNT", "synth brass", "brass", "analog bold 80s synth-pop new-wave funk", { shape: "two-saws", octave: 3, width: 18, cutoff: 700, resonance: 20, envelope: 32, attack: 24, decay: 1000 }),
  s("SYNT", "synth pluck", "pluck", "short bright house trance synth-pop", { shape: "square", octave: 3, width: 0, cutoff: 700, resonance: 40, envelope: 40, attack: 1, decay: 220 }),

  s("BD08", "808 kick", "kick", "round deep 808 hip-hop electro trap rnb", { tune: "F1", tone: 1200, decay: 700, accent: 70 }),
  s("BD08", "808 long kick", "kick", "long boom 808 trap hip-hop miami-bass", { tune: "F1", tone: 900, decay: 2200, accent: 60 }),
  s("BD09", "909 kick", "kick", "tight punchy 909 house techno", { tune: "G1", bendTime: 95, bend: 22, attack: 70, decay: 230 }),
  s("SD08", "808 snare", "snare", "snappy 808 hip-hop electro trap", { tune: "F#3", tone: 62, snap: 75, bodyDecay: 110, decay: 190 }),
  s("SD09", "909 snare", "snare", "bright hard 909 house techno", { tune: "F3", body: 125, snap: 85, decay: 170 }),
  s("CP08", "808 clap", "clap", "roomy 808 hip-hop electro trap rnb", { model: "808", tone: 1500, spread: 10, roomTime: 25, snap: 105, room: 75, decay: 420 }),
  s("CP08", "909 clap", "clap", "bright 909 house techno disco", { model: "909", tone: 1800, spread: 11, roomTime: 30, snap: 110, room: 70, decay: 360 }),
  s("TM08", "808 tom", "tom", "round 808 electro hip-hop", { tune: "G2", decay: 220, strike: 70, click: 15, noise: 45, noiseDecay: 130, noiseTone: 700 }),
  s("TM08", "808 conga", "conga", "round 808 electro latin house", { tune: "D4", decay: 150, strike: 40, click: 10, noise: 0, noiseDecay: 20, noiseTone: 700, gain: 4 }),
  s("TM09", "909 low tom", "tom", "punchy 909 house techno", { drum: "low", tune: "G3", decay: 420, bend: 9, noise: 25 }),
  s("TM09", "909 mid tom", "tom", "punchy 909 house techno", { drum: "mid", tune: "C3", decay: 360, bend: 9, noise: 25 }),
  s("TM09", "909 high tom", "tom", "punchy 909 house techno", { drum: "high", tune: "F3", decay: 300, bend: 9, noise: 25 }),
  s("RS08", "808 rim", "rim", "short dry 808 electro hip-hop reggae", { model: "808", tune: 1700, ring: 9, decay: 32, tone: 700 }),
  s("RS08", "claves", "clave", "short woody latin house electro", { model: "claves", tune: 2500, ring: 24, decay: 55, tone: 900 }),
  s("RS08", "909 rim", "rim", "hard 909 house techno new-wave", { model: "909", tune: 480, ring: 14, decay: 45, tone: 400 }),
  s("CB08", "808 cowbell", "cowbell", "808 electro hip-hop house freestyle", { tune: "G#5", tone: 900, decay: 230 }),
  s("MA08", "808 maracas", "shaker", "thin short 808 electro house", { tone: 6000, attack: 5, decay: 28 }),
  s("MA08", "shaker", "shaker", "soft shake house lo-fi latin afrobeat", { tone: 5000, attack: 32, decay: 75 }),
];

export interface KitRecipe { name: string; tags: string; what: string; sounds: string[] }

/** Our own kits, pad 1 on. */
export const KITS: KitRecipe[] = [
  { name: "808", tags: "808 hip-hop electro trap rnb 80s", what: "every 808 voice", sounds: ["808 kick", "808 snare", "closed hat", "open hat", "808 clap", "808 rim", "808 tom", "808 conga", "808 cowbell", "808 maracas", "claves", "crash", "808 long kick", "808 slide bass", "finger snap", "ride"] },
  { name: "909", tags: "909 house techno disco", what: "every 909 voice", sounds: ["909 kick", "909 snare", "closed hat", "open hat", "909 clap", "909 rim", "909 low tom", "909 mid tom", "909 high tom", "crash", "ride", "deep kick", "shaker", "tambourine", "acid bass", "synth pluck"] },
  { name: "new wave", tags: "new-wave synth-pop post-punk 80s italo", what: "80s drums, basses and synths", sounds: ["gated kick", "gated snare", "metal hat", "open hat", "wide clap", "909 rim", "syn drum", "808 cowbell", "synth bass", "fm bass", "wave bass", "crash", "poly keys", "wave lead", "warm pad", "fm bell"] },
  { name: "boom bap", tags: "boom-bap hip-hop lo-fi", what: "dusty drums, bass and keys", sounds: ["dusty kick", "dusty snare", "soft hat", "open hat", "hand clap", "808 rim", "bongo", "conga", "sub bass", "fm keys", "vibes", "ride", "kalimba", "string pluck", "shaker", "crash"] },
  { name: "house", tags: "house disco techno", what: "house drums, bass and chords", sounds: ["909 kick", "909 snare", "closed hat", "open hat", "909 clap", "909 rim", "conga", "shaker", "synth bass", "poly keys", "synth pluck", "crash", "deep kick", "tambourine", "woodblock", "acid bass"] },
  { name: "techno", tags: "techno industrial electro", what: "hard drums and noises", sounds: ["dirty kick", "909 snare", "metal hat", "open hat", "909 clap", "909 rim", "909 low tom", "909 high tom", "acid bass", "wave grit", "fm clang", "crash", "deep kick", "ride", "synth pluck", "fm pluck"] },
  { name: "trap", tags: "trap hip-hop drill rnb", what: "808s, snaps and bells", sounds: ["808 kick", "808 snare", "closed hat", "open hat", "wide clap", "808 rim", "808 slide bass", "sub bass", "finger snap", "glass bell", "fm bell", "crash", "808 long kick", "808 cowbell", "shaker", "warm pad"] },
  { name: "lo-fi", tags: "lo-fi hip-hop boom-bap jazz ambient", what: "soft drums, keys and mallets", sounds: ["dusty kick", "brush", "soft hat", "open hat", "finger snap", "808 rim", "shaker", "bongo", "sub bass", "fm keys", "vibes", "kalimba", "marimba", "warm pad", "string pluck", "ride"] },
];

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();
const CALLED = new Map(INSTRUMENTS.flatMap((i) => [i.type, i.name, ...i.also].map((n) => [plain(n), i] as const)));
export const soundNamed = (name: string): Sound | undefined => SOUNDS.find((x) => plain(x.name) === plain(name));
export const kitNamed = (name: string): KitRecipe | undefined => {
  const n = plain(name).replace(/ ?(drum )?(kit|machine)$/, "").replace(/^tr /, "");
  return KITS.find((k) => plain(k.name) === n || plain(k.name).replace(/ /g, "") === n.replace(/ /g, ""));
};

/** The settings a sound is stored with. */
export function storedSettings(sound: Sound): number[] {
  return withValues(sound.type, instrumentOf(sound.type).settings.map((x) => (x.unit.is === "gain" ? 12 : 0)), sound.values);
}

export interface Picked { instrument: Instrument; sound: Sound }

/** What someone means by "fm bass", "the FM synth", "wave" or "808 kick". Fails with what there is. */
export function pickSound(asked: string): Picked {
  const words = plain(asked).replace(/^(a|an|the) /, "").replace(/^doom ?os /, "").replace(/ instrument$/, "");
  const exact = soundNamed(words);
  if (exact) return { instrument: instrumentOf(exact.type), sound: exact };
  const instrument = CALLED.get(words) ?? CALLED.get(words.replace(/ synth$/, "")) ?? CALLED.get(`${words} synth`);
  if (instrument) return { instrument, sound: SOUNDS.find((x) => x.type === instrument.type)! };
  // "warm bass": every word has to be in it somewhere.
  const all = words.split(" "), fits = SOUNDS.filter((x) => { const t = ` ${plain(`${x.name} ${x.role} ${x.tags} ${instrumentOf(x.type).name}`)} `; return all.every((w) => t.includes(` ${w} `)); });
  if (fits[0]) return { instrument: instrumentOf(fits[0].type), sound: fits[0] };
  throw new Error(`no DOOM OS sound called "${asked}". Instruments: ${INSTRUMENTS.map((i) => i.name).join(", ")}. Sounds: ${SOUNDS.map((x) => x.name).join(", ")}`);
}

export const soundsOf = (type: InstrumentType) => SOUNDS.filter((x) => x.type === type);
export { INSTRUMENT_TYPES };
