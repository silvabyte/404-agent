/**
 * DOOM OS 0.7.4's 20 instruments and 11 drum kits: what they are and what they're good for, in our own words. None of its
 * presets or sounds are here. Its kits are only loaded on the unit.
 * The sounds and kits to load from here are 404-agent's own (doomos/sounds.ts).
 */
import { SOUNDS, type KitRecipe, type Sound } from "../doomos/sounds";
import type { InstrumentType } from "../formats/bindings";
import { addTags } from "./machines";
import { describeName, type Described } from "./tags";

export interface DoomInstrument {
  /** The type in DOOMOS/BINDINGS.DAT (docs/doom-os-bindings.md). */
  type: InstrumentType;
  /** What its browser calls it. */
  name: string;
  role: string;
  tags: string[];
}

export interface DoomKit {
  kit: string;
  /** What each pad has, from pad 1 on, or null if only the unit can tell. */
  pads: string[] | null;
  tags: string[];
}

const SYNTH_ERA = ["80s", "new wave", "synthpop", "synthwave"];
/** The sound of a machine, less what's about its hardware: these are models of it. */
const like = (machine: string, ...more: string[]) => [...describeName(machine).tags.keys(), ...more];

export const DOOM_INSTRUMENTS: DoomInstrument[] = [
  { type: "BASS", name: "BASS", role: "bass", tags: [...SYNTH_ERA, "funk", "electro", "hip hop", "house", "acid", "electronic"] },
  { type: "SYNT", name: "POLY", role: "synth", tags: [...SYNTH_ERA, "house", "ambient", "electronic"] },
  { type: "FMOP", name: "FM", role: "synth", tags: ["fm", "digital", ...SYNTH_ERA, "pop", "r&b", "house", "techno", "bright", "electronic"] },
  { type: "WAVE", name: "WAVE", role: "synth", tags: ["wave", "digital", ...SYNTH_ERA, "techno", "ambient", "industrial", "electronic"] },
  { type: "MALT", name: "MALLET", role: "mallet", tags: ["ambient", "world", "synthpop", "house", "electronic"] },
  { type: "PERC", name: "PERC", role: "perc", tags: ["electro", "techno", "house", "latin", "electronic"] },
  { type: "KICK", name: "Kick", role: "kick", tags: ["electro", "techno", "house", "electronic"] },
  { type: "SNAR", name: "Snare", role: "snare", tags: ["electro", "techno", "synthpop", "electronic"] },
  { type: "CLAP", name: "Clap", role: "clap", tags: ["electro", "house", "synthpop", "electronic"] },
  { type: "HATS", name: "Hats", role: "hat", tags: ["electro", "techno", "house", "electronic"] },
  { type: "RS08", name: "Rim", role: "rim", tags: like("TR-808") },
  { type: "CB08", name: "Bell", role: "cowbell", tags: like("TR-808", "freestyle") },
  // The browser's list and the types match up one to one. This pair is what's left when the others are matched.
  { type: "MA08", name: "Rasp", role: "shaker", tags: like("TR-808") },
  { type: "BD08", name: "Kick8", role: "kick", tags: like("TR-808") },
  { type: "BD09", name: "Kick9", role: "kick", tags: like("TR-909") },
  { type: "SD08", name: "Snare8", role: "snare", tags: like("TR-808") },
  { type: "SD09", name: "Snare9", role: "snare", tags: like("TR-909") },
  { type: "CP08", name: "Claps", role: "clap", tags: like("TR-808") },
  { type: "TM08", name: "Tom8", role: "tom", tags: like("TR-808") },
  { type: "TM09", name: "Tom9", role: "tom", tags: like("TR-909") },
];

const pads = (list: string) => list.split(", ");
export const DOOM_KITS: DoomKit[] = [
  { kit: "909", pads: pads("kick, snare, closed hat, open hat, clap, rim, low tom, mid tom, high tom, crash, long kick, snare 2, closed hat 2, accented clap, ride, hard kick"), tags: like("TR-909") },
  { kit: "808", pads: pads("kick, snare, closed hat, open hat, clap, rim, low tom, mid tom, high tom, cymbal, low conga, mid conga, high conga, claves, cowbell, maracas"), tags: like("TR-808") },
  { kit: "606", pads: pads("kick, snare, closed hat, open hat, clap, rim, low tom, high tom, cymbal, kick 2, snare 2, closed hat 2, open hat 2"), tags: like("TR-606") },
  { kit: "CR78", pads: pads("kick, snare, hat, cymbal, rim, metal beat, high bongo, low bongo, low conga, claves, cowbell, maracas, tambourine, guiro"), tags: like("CR-78") },
  { kit: "707", pads: pads("kick, snare, closed hat, open hat, clap, rim, low tom, mid tom, high tom, crash, kick 2, snare 2, cowbell, tambourine, ride"), tags: like("TR-707") },
  { kit: "727", pads: pads("high bongo, low bongo, muted conga, open conga, low conga, high timbale, low timbale, high agogo, low agogo, cabasa, maracas, short whistle, long whistle, quijada, star chime"), tags: like("TR-727") },
  // Tags from their names.
  { kit: "BOOM", pads: null, tags: ["hip hop", "boom bap", "boomy"] },
  { kit: "LOFI", pads: null, tags: ["hip hop", "lofi"] },
  { kit: "TRAP", pads: null, tags: ["trap", "hip hop"] },
  { kit: "DUST", pads: null, tags: ["hip hop", "boom bap", "lofi", "vintage"] },
  { kit: "DOOM", pads: null, tags: ["hip hop", "boom bap", "dark"] },
];

const MACHINES: Record<string, string> = { "08": "808", "09": "909" };
/** The machines an instrument or kit is modelled on, and its tags. */
export function describeDoom(x: DoomInstrument | DoomKit): Described {
  // A model of a machine is as good an example of its music as the machine. A kit named after a style is one of the best.
  const { machines, tags } = describeName("kit" in x ? x.kit : MACHINES[x.type.slice(2)] ?? "");
  return { machines, tags: addTags(tags, x.tags.map((t) => [t, "kit" in x && !x.pads ? 1 : 0.25])) };
}

/** What find_sounds calls the parts that sounds.ts tells apart. */
const PARTS: Record<string, string> = { keys: "synth", lead: "synth", pad: "synth", pluck: "synth", brass: "synth" };
export const partOf = (s: Sound) => PARTS[s.role] ?? s.role;
export const soundsOn = (i: DoomInstrument) => SOUNDS.filter((s) => s.type === i.type);
/** What a sound's own words say about it. */
export const describeSound = (s: Sound | KitRecipe): Described => describeName(`${s.name} ${s.tags}`);
