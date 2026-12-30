/**
 * What's known about drum machines and synths, by name: roughly when they're from, how they make sound, and the music
 * they're known for. Sample folders are named after them, so this is how "80s new wave" finds a folder called Linn-LM-2.
 *
 * A machine can be in several rows and gets the tags of all of them. One that isn't here is still found by its name,
 * and by any style words in it. Leave a machine out rather than guess. For the music, the ones best known for it come first.
 */
import { lookUp, type Phrases } from "./phrases";
import { words } from "./roles";

const ROWS: Array<[tags: string, names: string]> = [
  // ---- when, and how they make sound
  ["60s, analog, vintage, lofi, bossa nova", `Seeburg-Rhythm-Prince Seeburg-Select-A-Rhythm Wurlitzer-Swinging-Rhythm Maestro-Rhythm-Jester Korg-Minipops
    Keio-Checkmate Kent-K-200 Kinsman-Rhythm-Prince`],
  ["70s, analog, vintage, lofi, bossa nova", `Korg-Minipops-120P Korg-KR-Mini Korg-SR-120 Hammond-Auto-Vari64 Hammond-Rhythm2 Gulbransen-SAR-1 EKO-Ritmo-12 EKO-Ritmo20
    EKO-MusicBox-12 Elka-Drumstar-80 Elgam-Carousel Farfisa-Rhythm-Maker-16 Farfisa-Rhythm10 GEM-Drum15 Conn-Min-O-Matic Maestro-G2 Eminent-Solina-Rhitmix
    Electro-Harmonix-DRM-15 Electro-Harmonix-DRM-16 Electro-Harmonix-DRM-32 Roland-TR33 Roland-TR55 Roland-TR66 Roland-TR77 Roland-CR68 Roland-CR78
    Univox-SR-95 Univox-MicroRhytmer12 Solton-Disco-64 Korg-KR55 Boss-DR-55`],
  ["70s, analog, synth", `ARP-Axxe EMU-Modular Moog-Modular55 MultiMoog Serge-Modular Jen-SX1000 Korg-MS-10 Roland-System-100 Roland-SH3A Yamaha-CS-5 Yamaha-CS15D Yamaha-CS-40M`],
  ["70s, analog, disco", `Pollard-Syndrum-178 Pearl-SY-1 Star-Instruments-Synare-3 Star-Instruments-Synare-PS-1 Coron-Drum-Synce-DS-7 Electro-Harmonix-Spacedrum`],
  ["80s, analog", `Roland-TR808 Roland-TR606 Roland-CR8000 Roland-TR-909 Korg-KPR77 Boss-DR-110 SoundMaster-SM-8 SoundMaster-SR88 Fricke-MFB-501 Fricke-MFB-512
    Simmons-SDS5 Simmons-SDS8 Simmons-SDS200 Simmons-SDS400 Simmons-ClapTrap Mattel-Electronics-Synsonics-DRM Yamaha-MR-10 Boss-HC-2 Amdek-PCK-100
    Tama-TS-206 Tama-TS-305 Tama-TS-500 RSF-DD-30`],
  ["80s, analog, synth", `Roland-Jupiter8 Roland-MC-202 Korg-Monopoly Korg-Trident Korg-Poly-800 Rhodes-Polaris Formanta-Radio-Plant-Polivoks Oberheim-Matrix-1000`],
  ["80s, digital", `Linn-LM-1 Linn-LM-2 Linn-Linndrum Linn-9000 Forat-F-9000 Oberheim-DMX Oberheim-DX EMU-Drumulator EMU-E-Drum EMU-SP-12 EMU-SP1200 Sequential-Circuits-Drumtraks
    Sequential-Circuits-Tom Sequential-Circuits-Studio-440 MXR-185 Roland-TR707 Roland-TR727 Roland-TR505 Roland-TR626 Roland-DDR-30 Roland-CR1000
    Roland-R8 Roland-R5 Roland-S-550 Roland-W-30 Roland-U110 Roland-U220 Roland-D-10-L-A Roland-D-110-L-A Roland-MT32 Yamaha-RX-11 Yamaha-RX-15 Yamaha-RX-17 Yamaha-RX-21
    Yamaha-RX-21L Yamaha-RX-5 Yamaha-RX-7 Yamaha-RX-120 Yamaha-PTX8 Yamaha-TX16W-Typhoon-OS Yamaha-VSS-100 Korg-DDM110 Korg-DDM220 Korg-DDD1 Korg-DDD5 Korg-DRM-1 Korg-DSS-1
    Korg-M1 Korg-T1 Korg-T3 Korg-PSS-50 Kawai-R-100 Kawai-R-50 Kawai-R-50e Kawai-K1 Kawai-K4 Kawai-XD-5 Casio-RZ-1 Casio-SK-1 Casio-SK5 Casio-CZ-230S Boss-DR-220A Boss-DR-220E Boss-DR-Pad-DRP-I
    Boss-DR-Pad-DRP-II Boss-DR-Pad-DRP-III Simmons-SDS7 Simmons-SDS-9 Simmons-SDS1 Simmons-SDS1000 Simmons-SDS2000 Simmons-MTX9 Simmons-SDX
    Fairlight-CMI-IIc Fairlight-CMI-IIx Fairlight-CMI-III New-England-Digital-Synclavier Ensoniq-Mirage Ensoniq-EPS Sakata-DPM48 Cheetah-SpecDrum Cheetah-MD16
    MPC-DSM-2 Technics-PCM-DP50 Akai-MPC60`],
  ["80s, toy, lofi", `Casio-VL-1 Casio-VL-Tone Casio-PT-1 Casio-PT-30 Casio-PT-68 Casio-PT-82 Casio-MT-18 Casio-MT-100 Casio-MT-500 Casio-MT-800 Casio-CT-310 Casio-CT-403 Casio-HT-700
    Casio-SK-1 Casio-SK5 Yamaha-PS-1 Yamaha-PS-2 Yamaha-PS-3 Yamaha-PSS-130 Yamaha-PSS-140 Yamaha-VSS-100 Yamaha-DD-5 Yamaha-DD-10 Mattel-Electronics-Synsonics-DRM`],
  ["80s, fm, digital, synth", "Yamaha-DX7"],
  ["90s, fm, digital, synth", "Yamaha-FS1R Yamaha-SY22 Yamaha-SY35 Yamaha-TG-33"],
  ["90s, digital, synth", "Yamaha-SY85"],
  ["90s, digital", `Alesis-SR16 Boss-DR-550 Boss-DR-550-MK2 Boss-DR-660 Boss-DR-5 Boss-DR-202 Roland-R8-MKII Roland-R-70 Roland-CR-80 Roland-TD-7 Roland-TD10 Roland-SPD-8 Roland-SPD-20
    Roland-JD-800 Roland-JD-990 Roland-JV-2080 Roland-MC-303 Roland-MC-505 Roland-JX-305 Roland-D-70-L-A Yamaha-RY-10 Yamaha-RY-30 Yamaha-RY-8 Yamaha-RY20 Yamaha-RM-50 Yamaha-RM1X
    Yamaha-SU700 Yamaha-EX-5 Yamaha-DJX Korg-01W Korg-05R-W Korg-X5 Korg-S3 Korg-Wavestation Korg-Wavestation-SR Korg-Wavedrum Korg-Prophecy Korg-Z1 Korg-TR-Rack Korg-Triton Korg-Electribe-ER-1
    EMU-Proteus1 EMU-Proteus3 EMU-Proteus-2000 EMU-Pro-Cussion EMU-Orbit-9090 EMU-Orbit-3 EMU-Planet-Phatt EMU-Planet-Earth EMU-Xtreme-Lead-1 Kurzweil-K2000 Kurzweil-K2500
    Ensoniq-ASR-X Ensoniq-ASR-X-Pro Ensoniq-SQ-R-Plus Ensoniq-ZR-76 Novation-DrumstationV1 Novation-Nova Quasimidi-Rave-o-lution-309 Quasimidi-Technox Clavia-Nord-Modular Clavia-Micro-Modular Electron-Sidstation`],
  ["90s, analog", "Jomox-Xbase09 Jomox-Airbase99 Vermona-DRM1 Doepfer-MS-404 MAM-ADX-1"],
  ["2000s, digital", `Alesis-SR-18 Boss-DR-770 Boss-DR-880 Boss-SP-505 Roland-MC-909 Roland-MC-808 Roland-MC09 Roland-MV8800 Roland-SH-32 Roland-SP-606 Roland-SPD-S Roland-TD-20 Roland-Juno-D Roland-D-2
    Roland-XV-5080 Yamaha-AN200 Yamaha-CS6 Yamaha-Motif-ES-Series Yamaha-Motif-ES6 Yamaha-Motif-ES8 Yamaha-RS-7000 Yamaha-Tenori-On Korg-ES-1-MKII Korg-Electribe-EMX-1 Korg-Electribe-ESX-1
    Korg-Radias Korg-DS-10 EMU-MoPhatt EMU-MP-7 EMU-PX-7 EMU-XL-7 Elektron-MachineDrum-SPS1-MKII Elektron-Monomachine Linn-AdrenaLinn1`],
  ["2000s, analog", "Jomox-Mbase01 Jomox-Xbase888 Moog-Voyager Cwejman-S1 Cwejman-S1-MK2 Vermona-DRM1-MK2 Vermona-DRM1-MK3"],
  ["2010s, analog", "Fricke-MFB-522 Mutable-Instruments-Anushry Novation-Bass-Station-2"],
  ["2010s, digital", "Clavia-Nord-Drum Korg-Volca-Sample Noise-Engineering-Basimilus-Iteritas Sonic-Potions-LXR Teenage-Engineering-PO-12"],

  // ---- the music they're known for
  ["new wave, synthpop, punchy", `Linn-LM-1 Linn-LM-2 Linn-Linndrum Oberheim-DMX Oberheim-DX EMU-Drumulator Sequential-Circuits-Drumtraks Sequential-Circuits-Tom Roland-TR707 MXR-185 Yamaha-RX-11 Yamaha-RX-15 Yamaha-RX-5
    Korg-DDM110 Simmons-SDS5 Simmons-SDS7`],
  ["new wave, synthpop", `Roland-CR78 Roland-TR606 Roland-TR808 Boss-DR-55 Boss-DR-110 Korg-KPR77 Korg-KR55 Simmons-SDS8 Simmons-SDS-9 Simmons-ClapTrap Casio-VL-1 Casio-VL-Tone Roland-CR8000 Fairlight-CMI-IIc Fairlight-CMI-IIx
    New-England-Digital-Synclavier Yamaha-DX7 Roland-Jupiter8 Roland-MC-202 Korg-MS-10 Korg-Monopoly`],
  ["post-punk", "Boss-DR-55 Roland-TR606 Oberheim-DMX EMU-Drumulator Roland-CR78 Pearl-SY-1 Simmons-SDS5"],
  ["pop", "Linn-LM-1 Linn-LM-2 Linn-Linndrum Linn-9000 Oberheim-DMX Yamaha-DX7 Korg-M1 Alesis-SR16 Yamaha-RX-5"],
  ["funk", "Linn-LM-1 Linn-LM-2 Linn-Linndrum Oberheim-DMX Simmons-SDS5 Simmons-ClapTrap"],
  ["synthwave", "Linn-LM-2 Linn-Linndrum Linn-LM-1 Oberheim-DMX Simmons-SDS5 Simmons-SDS7 Simmons-SDS8 Roland-TR707 Yamaha-DX7 Roland-Jupiter8"],
  ["electro, hip hop, boomy", "Roland-TR808"],
  ["trap, r&b, house, techno, miami bass, drum and bass", "Roland-TR808"],
  ["house, techno, punchy", "Roland-TR-909"],
  ["trance, hip hop", "Roland-TR-909"],
  ["house, italo disco, acid", "Roland-TR707 Roland-TR727 Roland-TR505 Roland-TR626"],
  ["latin, freestyle", "Roland-TR727 Yamaha-RX-21L Roland-TR707"],
  ["acid, electro, industrial, techno, thin", "Roland-TR606"],
  ["electro, freestyle, hip hop", "Oberheim-DMX Oberheim-DX Linn-LM-2 Linn-Linndrum EMU-Drumulator Simmons-SDS5 Roland-CR8000 Yamaha-RX-11 Yamaha-RX-15"],
  ["hip hop, boom bap, gritty, punchy", "EMU-SP1200 EMU-SP-12 Akai-MPC60 Ensoniq-ASR-X Ensoniq-EPS Ensoniq-Mirage Casio-RZ-1"],
  ["gritty, lofi", "Casio-SK-1 Casio-SK5 Cheetah-SpecDrum Yamaha-VSS-100"],
  ["hip hop, r&b", "EMU-Planet-Phatt EMU-MoPhatt EMU-MP-7 Linn-9000 Roland-MV8800 Korg-Triton Boss-DR-202 Boss-SP-505"],
  ["industrial", "EMU-Drumulator Yamaha-RX-5 EMU-SP-12 Korg-DDD1 Ensoniq-Mirage Ensoniq-EPS Sequential-Circuits-Drumtraks Kawai-R-50 Alesis-SR16"],
  ["house", "Korg-M1 Casio-RZ-1 Roland-JD-800 Roland-R8"],
  ["techno, house, trance", `Jomox-Xbase09 Jomox-Airbase99 Jomox-Mbase01 Jomox-Xbase888 Novation-DrumstationV1 Quasimidi-Rave-o-lution-309 Quasimidi-Technox Roland-MC-303 Roland-MC-505 Roland-MC-909 Roland-MC-808
    EMU-Orbit-9090 EMU-Orbit-3 EMU-XL-7 Elektron-MachineDrum-SPS1-MKII Korg-Electribe-ER-1 Korg-Electribe-EMX-1 Korg-Electribe-ESX-1 Yamaha-RM1X Yamaha-RS-7000 Doepfer-MS-404 MAM-ADX-1`],
  ["drum and bass", "Roland-R8 Roland-R8-MKII Yamaha-RY-30 Ensoniq-ASR-X Roland-JV-2080"],
  ["disco", "Roland-CR78 Roland-CR68 Korg-KR55 Solton-Disco-64 Roland-TR77"],
  ["krautrock, soul", "Korg-Minipops Korg-Minipops-120P Farfisa-Rhythm10 Farfisa-Rhythm-Maker-16 Maestro-Rhythm-Jester Elka-Drumstar-80 EKO-Ritmo-12"],
  ["acoustic, rock", "Roland-TD-20 Roland-TD10 Roland-TD-7 Alesis-SR16 Alesis-SR-18 Boss-DR-880 Boss-DR-770 Millenium-MPS-400 Yamaha-DTXpress Yamaha-DTXpress-II"],
  ["world", "EMU-Planet-Earth EMU-Proteus3 EMU-Pro-Cussion Roland-SPD-20"],
  ["chiptune, digital, lofi", "Nintendo-Gameboy-LSDJ Nintendo-Game-Boy-Advance-SP Electron-Sidstation"],
];

/** Short names people and sample packs use, for the machine they mean. */
const ALSO: Record<string, string> = {
  "808": "Roland-TR808", "909": "Roland-TR-909", "707": "Roland-TR707", "727": "Roland-TR727", "606": "Roland-TR606", "505": "Roland-TR505", "626": "Roland-TR626",
  linndrum: "Linn-LM-2", "linn linndrum": "Linn-LM-2", linn: "Linn-LM-2", dmx: "Oberheim-DMX", drumulator: "EMU-Drumulator", drumtraks: "Sequential-Circuits-Drumtraks", synclavier: "New-England-Digital-Synclavier",
  fairlight: "Fairlight-CMI-IIx", simmons: "Simmons-SDS5", "sds v": "Simmons-SDS5", "vl tone": "Casio-VL-1", "casio vl tone": "Casio-VL-1", minipops: "Korg-Minipops", "mini pops": "Korg-Minipops",
  machinedrum: "Elektron-MachineDrum-SPS1-MKII", syncussion: "Pearl-SY-1", m1: "Korg-M1", "xv 5080": "Roland-XV-5080", syndrum: "Pollard-Syndrum-178",
  "game boy": "Nintendo-Gameboy-LSDJ", "jupiter 8": "Roland-Jupiter8", specdrum: "Cheetah-SpecDrum", "minipops 120 p": "Korg-Minipops-120P",
};

export const compact = (name: string) => words(name).join("");

/** Tags, each with how good an example this is of it, from 1 down to 0. */
export type Tags = Map<string, number>;
export const addTags = (to: Tags, more: Iterable<[string, number]>) => { for (const [t, n] of more) to.set(t, Math.max(n, to.get(t) ?? 0)); return to; };

const SAME = new Map(Object.entries(ALSO).map(([also, name]) => [compact(also), compact(name)]));
const idOf = (name: string) => SAME.get(compact(name)) ?? compact(name);

const TAGS = new Map<string, Tags>(), count = new Map<string, number>();
for (const [tags, names] of ROWS) for (const name of names.split(/\s+/)) for (const t of tags.split(", ")) {
  const nth = count.get(t) ?? 0, of = TAGS.get(idOf(name)) ?? new Map();
  TAGS.set(idOf(name), addTags(of, [[t, 8 / (8 + nth)]]));
  count.set(t, nth + 1);
}

/** Every way to write a machine's name, to the machines it can mean. */
const NAMES: Phrases<Set<string>> = new Map();
const name = (as: string, id: string) => { NAMES.set(as, (NAMES.get(as) ?? new Set()).add(id)); };
/** Model names alone, like RX5. After another maker's name it's another machine: Boss-PS-2 isn't Yamaha's PS-2. */
const MODELS = new Set<string>(), MAKERS = new Set(["kay"]);
const written = new Set(ROWS.flatMap(([, names]) => names.split(/\s+/)));
for (const full of written) {
  const id = idOf(full);
  name(compact(full), id);
  MAKERS.add(words(full)[0]!);
  // "RX5" without the maker, if that's enough to know it by.
  const model = compact(full.slice(full.indexOf("-") + 1));
  if (full.includes("-") && model.length >= 3 && /\p{L}/u.test(model) && /\p{N}/u.test(model)) {
    MODELS.add(model);
    name(model, id);
  }
}
for (const [also, id] of SAME) NAMES.set(also, new Set([id]));

/** The machines named here, the tags they give, and the words that weren't part of a machine's name. */
export function machinesIn(list: string[]): { machines: string[]; tags: Tags; rest: string[] } {
  const { found, rest } = lookUp(list, NAMES, (phrase, before) => !before || !MODELS.has(phrase) || !MAKERS.has(before));
  const machines = [...new Set(found.flatMap((ids) => [...ids]))];
  return { machines, tags: addTags(new Map(), machines.flatMap((id) => [...TAGS.get(id) ?? []])), rest };
}
