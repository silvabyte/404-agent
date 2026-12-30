/** The words for how something sounds and what it's for, in requests and in names of folders and pads. */
import { addTags, machinesIn, type Tags } from "./machines";
import { lookUp, type Phrases } from "./phrases";
import { ROLES, words } from "./roles";

export type Kind = "era" | "genre" | "engine" | "character" | "role";

/** Tag, then other ways to say it. */
const VOCABULARY: Record<Kind, string> = {
  era: `60s: 1960s, sixties; 70s: 1970s, seventies; 80s: 1980s, eighties; 90s: 1990s, nineties; 2000s: 00s, y2k; 2010s: 10s`,
  genre: `new wave: newwave, new romantic; synthpop: electropop, techno pop; post-punk: coldwave, darkwave, goth, gothic; pop: city pop; funk: funky, minneapolis; synthwave: retrowave, outrun, vaporwave; electro; hip hop: hiphop, rap, gangsta, g funk;
    boom bap; trap: drill; r&b: rnb, new jack swing; miami bass; house: deep house, chicago house, garage, four on the floor, 4 on the floor; techno: tekno, detroit techno; trance: goa; acid: acid house; freestyle; italo disco: italo; disco; latin: salsa, samba, afro cuban;
    bossa nova: bossa; industrial: ebm; drum and bass: dnb, drum bass, drum n bass, jungle, breakbeat; krautrock; soul: neo soul; ambient; rock; jazz; world: ethnic, oriental, african, afro, indian; chiptune: chip, 8 bit; reggae: dub, dancehall`,
  engine: `analog: analogue, anlg; digital: pcm; fm: fm synthesis, frequency modulation; wave: wavetable; acoustic: natural, real`,
  character: `vintage: retro, old school; lofi: dusty, dust; gritty: dirty, crunchy, dirt, 12 bit, distorted; punchy: punch, tight; boomy: boom, deep, subby; hard: heavy, aggressive; soft: mellow, warm; bright: metallic; dark; thin;
    electronic: elektronik; toy; gated: gated reverb; noisy; clean`,
  role: `kick: kicks, kick drum, bass drum, bd; snare: snares, snare drum, sd, brushes; rim: rimshot, rim shot, side stick; clap: claps, handclap, hand clap; hat: hats, hihat, hihats, hi hat, hi hats, hh; closed hat: closed hats, closed hihat, closed hi hat, chh;
    open hat: open hats, open hihat, open hi hat, ohh; tom: toms, tom tom; cymbal: cymbals; crash: crashes, crash cymbal, splash; ride: ride cymbal; conga: congas; bongo: bongos; timbale: timbales; agogo: agogos; cowbell: cowbells, cow bell;
    shaker: shakers, maraca, maracas, cabasa; tambourine: tamb; clave: claves; woodblock: wood block; guiro; cuica; triangle; whistle; snap: snaps, finger snap; perc: percussion, percussive; bell: bells, chime; scratch: scratches;
    fx: sfx, effect, effects, sound effect; vocal: vocals, vox, voice; loop: loops, break, breaks; mallet: mallets, marimba, vibraphone; bass: basses, bassline, bass line, sub bass, 303; synth: synths, synthesizer, pad sound, poly, chords, lead, leads, stab, stabs, pluck, strings, brass, organ, arp, keys, piano, electric piano, melody;
    drums: drum, drum kit, drum kits, drum machine, drum machines, kit, kits, drum sounds, drumkit`,
};

interface Tag { kind: Kind; tag: string }
const PHRASES: Phrases<Tag> = new Map();
for (const [kind, list] of Object.entries(VOCABULARY) as Array<[Kind, string]>) for (const entry of list.split(";")) {
  const [tag, also = ""] = entry.split(":").map((s) => s.trim()) as [string, string?];
  for (const said of [tag, ...also.split(",")]) if (said.trim()) PHRASES.set(words(said).join(""), { kind, tag });
}
/** Words in names, where "deep kick" is a kick and "kit" says nothing. */
const IN_NAMES: Phrases<Tag> = new Map([...PHRASES].filter(([, t]) => t.kind !== "role"));

/** Styles close enough to do for one another. */
const NEAR: Array<string[]> = [
  ["new wave", "synthpop", "post-punk"], ["synthpop", "italo disco", "synthwave", "pop"], ["hip hop", "boom bap", "trap", "r&b"], ["electro", "freestyle", "miami bass"], ["house", "techno", "acid"], ["techno", "trance", "acid", "industrial"],
  ["post-punk", "industrial"], ["disco", "italo disco", "funk", "house"], ["funk", "soul", "r&b"], ["latin", "bossa nova", "world"], ["rock", "pop"],
];
export const near = (genre: string): Set<string> => new Set(NEAR.filter((n) => n.includes(genre)).flat().filter((g) => g !== genre));

/** What a request asks for. */
export interface Wanted {
  era: string[];
  genre: string[];
  engine: string[];
  character: string[];
  role: string[];
  machines: string[];
  /** Words that aren't any of those. Sounds with them in the name or path are what's meant, if there are any. */
  words: string[];
  /** It's for a beat: drums first, but other sounds are welcome. */
  beat: boolean;
  /** Everything it says, for names that are also words: the DUST kit. */
  said: string[];
}

const BEAT = new Set(["beat", "beats", "groove", "grooves", "rhythm", "rhythms", "song", "track", "tracks", "music", "pattern", "patterns", "jam"]);
const FILLER = new Set(`a an the some any my me i we you us it its of for from in on with and or to that this these those is are be was like want need give get find make build create use using pick choose load show play put
  please can could would should something someone sound sounds sounding sample samples instrument instruments style styles type kind vibe vibes feel good great nice best cool new old era music classic really very s all across stack card sd doom os pad pads bank slot project`.split(/\s+/));

/** Where a sound should go, which says nothing about the sound: "on pad B2". */
const PLACE = /\b(?:(?:pads?|bank|slot)\s+[a-j](?:\s*-?\s*\d{1,2})?|(?:on|onto|to|in|into|at)\s+[a-j]\s*-?\s*\d{1,2}|project\s+\d{1,2})\b/gi;

export function readRequest(request: string): Wanted {
  const said = words(request.replace(/\bdoom\s*os\b/gi, " "));
  const { machines, rest } = machinesIn(words(request.replace(PLACE, " ").replace(/\b(r)\s*(&|n|and)\s*(b)\b/gi, "rnb").replace(/\b(d)\s*(&|n|and)\s*(b)\b/gi, "dnb")));
  const { found, rest: other } = lookUp(rest, PHRASES);
  const of = (kind: Kind) => [...new Set(found.filter((t) => t.kind === kind).map((t) => t.tag))];
  const role = of("role");
  // An ambient pad is a sound. The kick pad is a place.
  if (!role.length && !machines.length && other.some((w) => w === "pad" || w === "pads")) role.push("synth");
  // An 808 bass is a long 808 kick.
  if (role.includes("bass") && machines.includes("rolandtr808")) role.push("kick");
  return {
    era: of("era"), genre: of("genre"), engine: of("engine"), character: of("character"), role, machines,
    words: [...new Set(other.filter((w) => !FILLER.has(w) && !BEAT.has(w) && !/^\d+$/.test(w)))],
    beat: other.some((w) => BEAT.has(w)), said,
  };
}

export interface Described { machines: string[]; tags: Tags }

/** Fm9 is a chord, not FM. */
const CHORD = /\b[A-G][#b]?m(aj)?\d+\b/g;

/** What a folder's or pad's name says about its sounds. */
export function describeName(name: string): Described {
  const { machines, tags, rest } = machinesIn(words(name.replace(CHORD, " ")));
  return { machines, tags: addTags(tags, lookUp(rest, IN_NAMES).found.map((t) => [t.tag, 0.5])) };
}

const known = new Set([...ROLES, "drums"]);
for (const t of PHRASES.values()) if (t.kind === "role" && !known.has(t.tag)) throw new Error(`no sound is ever a ${t.tag}`);

/** Era, genre, engine and character, in that order: the order to show tags in. */
const ORDER = [...new Set([...PHRASES.values()].filter((t) => t.kind !== "role").map((t) => t.tag))];
export const inOrder = (tags: Iterable<string>) => [...tags].sort((a, b) => (ORDER.indexOf(a) + 1 || 999) - (ORDER.indexOf(b) + 1 || 999));
