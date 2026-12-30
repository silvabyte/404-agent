/** What a sound is (kick, snare, open hat...), from its name. Sample libraries spell these in dozens of ways. */

/** Lower-case words of a name or path, split at punctuation, camelCase and digits: "TR808-SnareHi02" is tr 808 snare hi 02. */
export const words = (s: string): string[] => s
  .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]{2,})([A-Z][a-z]{2,})/g, "$1 $2")
  .toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];

/** The first that fits wins, so the exact ones come before the loose ones. Tried on the name's words joined with spaces. */
const PATTERNS: Array<[role: string, pattern: RegExp]> = [
  ["loop", /\b(loops?|breakbeats?|breaks?|grooves?|patterns?)\b/],
  ["open hat", /\b(o ?h ?h?|oh ?hh?|hh ?op?(e?n)?|h ?hat ?op?(e?n)?|hats? op?(e?n)?|hi ?hats? op?(e?n)?|op(e?n)? ?(h|hh|hi ?h(at)?s?|hats?)|h ?ho|o ?(hi)?hats?|ophh|hhop\w*|hho\w*)\b/],
  ["closed hat", /\b(c ?h ?h[a-z]{0,2}|ch|(c|cl|clo|cls|close|clo?se?d) ?(h|hh|hi ?h(at)?s?|hats?)|hh ?(c|cl|clo|cls|close|clo?se?d|p(ed(al)?)?)|h ?c|(hi ?h(at)?s?|h?hats?) ?(c|cl|clo|cls|close|clo?se?d|ped(al)?)|clhh|(pedal|foot|ped|tight|short) ?(hh|hi ?hats?|hats?)|clhat|phh)\b/],
  ["hat", /\b(hh\w?|hi ?hats?|\w?hats?|hhats?|hihat\w*|hi hh?|xvhat|high ?hats?)\b/],
  ["rim", /\b(rim\w*|rm|rs|side ?st\w*|sst[a-z]?|x ?sticks?|cross ?sticks?|sidestick|stick)\b/],
  ["clap", /\b(\w*claps?|cl?ps?|hcp?|handclap\w*)\b/],
  ["kick", /\b(\w*kicks?\w{0,2}|k[ic]?ks?|\w*kik\w*|kck|kic|bd\w?|b ?drums?|bass ?dr\w*|\w+bassdr\w*|bdrum|gkick|kickme|hopkik)\b/],
  ["snap", /\b(finger ?)?snaps?\b/],
  ["snare", /\b(\w*snares?[a-z]{0,2}|snaredrum\w*|sn|\w*snr\w?|snroll|snar|sd\w?|s ?drum|hopsnr|brush\w*)\b/],
  ["cowbell", /\b(cow ?b\w*|cowb\w*|cb|cwbell|cow)\b/],
  ["tambourine", /\b(tamb?\w*|tmb)\b/],
  ["shaker", /\b(shak\w*|sha|shk|marac\w*|mar|cabas\w*|cab)\b/],
  ["conga", /\b(cong\w*|cng|cg|tumba|quinto)\b/],
  ["bongo", /\b(bong\w*|bng|bg)\b/],
  ["timbale", /\b(timb\w*)\b/],
  ["agogo", /\bago\w*\b/],
  ["clave", /\b(clav(es?)?|clv)\b/],
  ["woodblock", /\b(wood ?bl\w*|wood|wb|block|wdblk|temple)\b/],
  ["guiro", /\bg[ui]{2}r\w*\b/],
  ["cuica", /\b(cuic\w*|quica)\b/],
  ["triangle", /\b(triang\w*|tri)\b/],
  ["whistle", /\bwhis\w*\b/],
  ["tom", /\b(\w{0,2}toms?(?!p)[a-z]{0,3}|[lmh] ?t|mid ?tom|tm|toml\w*|floor)\b/],
  ["crash", /\b(crash\w*|crs?h?|splash|china|chinese)\b/],
  ["ride", /\b(ride?s?\w?|rd|rc)\b/],
  ["cymbal", /\b(cym\w*|cy|sizzle|gong)\b/],
  ["perc", /\b(xv)?(perc\w*|per|prc|pc|bodhran|zarb|slap|tabla|djembe|ashiko|udu|surdo|baya|taiko|timpani|timp|castanet\w*|castan\w*|handdrum|dhol|doumbek|darbuka|cajon|balafon|gankokwe|caxixi|quijada|vibra ?slap|syndrum|synare|metronome|clicks?)\b/],
  ["fx", /\b(\w?s ?fx|[ed]?fx|effects?|x?zaps?|sirens?|lasers?|noises?|noiz|gun(shot)?|explosion|thunder|boing|bleeps?|blipp?s?)\b/],
  ["scratch", /\b(scratch\w*|scr)\b/],
  ["vocal", /\b(vox|vocals?|voice\w*|choir|uh|hey|yeah)\b/],
  ["mallet", /\b(mallets?|marimba|vibes|vibraphone|xylo\w*|kalimba|glock\w*)\b/],
  ["bell", /\b(\w*bells?|chimes?)\b/],
  ["bass", /\b(\w{0,3}bass\w{0,2}|sub)\b/],
  ["synth", /\b(synth?s?|syn|poly|chords?|stabs?|leads?|pads?|strings?|brass|arps?|pluck|keys|rhodes|e ?piano|piano|organ|saw)\b/],
];

export const ROLES = PATTERNS.map(([role]) => role);

/** Asking for one of these takes any of them. */
const FAMILIES: Record<string, string[]> = {
  hat: ["hat", "closed hat", "open hat"],
  cymbal: ["cymbal", "crash", "ride"],
  perc: ["perc", "conga", "bongo", "timbale", "agogo", "clave", "woodblock", "guiro", "cuica", "triangle", "whistle", "cowbell", "shaker", "tambourine", "snap", "bell"],
  synth: ["synth", "mallet"],
  bell: ["bell", "cowbell"],
};
export const DRUMS = [...new Set(["kick", "snare", "rim", "clap", "tom", ...FAMILIES.hat!, ...FAMILIES.cymbal!, ...FAMILIES.perc!])];
export const isA = (role: string, asked: string): boolean => (asked === "drums" ? DRUMS : FAMILIES[asked] ?? [asked]).includes(role);

/** What a sound with this name is, if the name says so. */
export function roleOf(name: string): string | undefined {
  const s = words(name).filter((w) => !/^\d/.test(w)).join(" ");
  return PATTERNS.find(([, p]) => p.test(s))?.[0];
}
