/**
 * Project settings: the `7D proj 00` reply to `FD proj 00` on channel 5 (28 little-endian
 * words + a 32-byte name; PADCONF.BIN keeps the same words big-endian at 0x10), and the
 * global set-parameters that change them. Source: SparkyMK2 docs/re/03-parameters.md.
 */
import { BANKS, unitName } from "./pads";
import type { SetParam } from "./padblock";

export const SETTINGS_WORDS = 28;
export const ID_TEMPO = 0x0a, ID_TEMPO_SELECT = 0x0b, ID_BANK_PROTECT = 0x17, ID_BANK_TEMPO = 0x21, ID_BANK_VOLUME = 0x35;

export interface BankSettings { bank: string; tempo: number; volume: number; protect: boolean }
export interface ProjectSettings {
  project: number;
  name: string;
  tempo: number;
  tempoSelect: "project" | "bank";
  banks: BankSettings[];
}

/** Decode the 28 settings words (already in host order) plus the name. */
export function decodeSettings(project: number, words: number[], name: string): ProjectSettings {
  const w0 = words[0]! >>> 0;
  return {
    project,
    name: name.replace(/\0.*$/s, "").trimEnd(),
    tempo: (w0 & 0xffff) / 100,
    tempoSelect: w0 & 0x10000 ? "project" : "bank",
    banks: [...BANKS].map((bank, k) => {
      const w = words[12 + k]! >>> 0;
      const vw = words[23 + (k >> 1)]! >>> 0;
      return { bank, protect: !!(w & 1), tempo: ((w >>> 1) & 0xffff) / 100, volume: 127 - ((k & 1 ? vw >>> 16 : vw) & 0xffff) };
    }),
  };
}

/** Encode settings back into words (for the simulated unit and PADCONF fixtures). */
export function encodeSettings(s: ProjectSettings, base: number[] = new Array(SETTINGS_WORDS).fill(0)): number[] {
  const w = [...base];
  w[0] = (Math.round(s.tempo * 100) & 0xffff) | (s.tempoSelect === "project" ? 0x10000 : 0);
  s.banks.forEach((b, k) => {
    w[12 + k] = (b.protect ? 1 : 0) | ((Math.round(b.tempo * 100) & 0xffff) << 1);
    const i = 23 + (k >> 1);
    const v = (127 - b.volume) & 0xffff;
    w[i] = k & 1 ? ((w[i]! & 0xffff) | (v << 16)) >>> 0 : ((w[i]! & 0xffff0000) | v) >>> 0;
  });
  return w;
}

/** What a project has the first time it's opened. */
export const newProject = (project: number): ProjectSettings => ({
  project, name: defaultName(project), tempo: 90, tempoSelect: "bank",
  banks: [...BANKS].map((bank) => ({ bank, protect: false, tempo: 90, volume: 127 })),
});
export const defaultName = (project: number) => `PROJECT_${String(project).padStart(2, "0")}`;

/** The unit only gives the settings of the project it's in. For another it answers with just the number. */
export const isBareSettingsReply = (p: Uint8Array) => p[0] === 0x7d && p.length < 3 + 4;

export function parseSettingsReply(p: Uint8Array): ProjectSettings {
  if (p.length < 3 + SETTINGS_WORDS * 4 || p[0] !== 0x7d) throw new Error("not a project settings reply");
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const words = Array.from({ length: SETTINGS_WORDS }, (_, i) => v.getUint32(3 + 4 * i, true));
  const name = new TextDecoder("latin1").decode(p.slice(3 + SETTINGS_WORDS * 4, 3 + SETTINGS_WORDS * 4 + 32));
  return decodeSettings(p[1]! + 1, words, name);
}

export function encodeSettingsReply(s: ProjectSettings, base?: number[]): Uint8Array {
  const out = new Uint8Array(3 + SETTINGS_WORDS * 4 + 32);
  out[0] = 0x7d;
  out[1] = s.project - 1;
  const v = new DataView(out.buffer);
  encodeSettings(s, base).forEach((x, i) => v.setUint32(3 + 4 * i, x >>> 0, true));
  out.set(new TextEncoder().encode(s.name.padEnd(32, " ").slice(0, 32)), 3 + SETTINGS_WORDS * 4);
  return out;
}

export interface TempoHeard { bpm: number; from: string }

/** The tempo that's playing: the project's, or with tempo select on "bank" the selected bank's (0-based). */
export function tempoHeard(s: ProjectSettings, bank: number): TempoHeard {
  const b = s.tempoSelect === "bank" ? s.banks[bank] : undefined;
  return b ? { bpm: b.tempo, from: `bank ${b.bank}` } : { bpm: s.tempo, from: "project" };
}

/** The edit that sets the tempo that's playing (tempoHeard), whichever one that is. */
export function setTempoHeard(cur: ProjectSettings, bank: number, bpm: number, e: SettingsEdit): SettingsEdit {
  if (e.tempo !== undefined) throw new Error("give tempo or tempoHeard, not both");
  const label = BANKS[bank]!, banks = e.banks ?? [];
  if ((e.tempoSelect ?? cur.tempoSelect) === "project") return { ...e, tempo: bpm };
  return { ...e, tempo: bpm, banks: [...banks.filter((b) => b.bank !== label), { ...banks.find((b) => b.bank === label), bank: label, tempo: bpm }] };
}

export interface SettingsEdit {
  tempo?: number;
  tempoSelect?: "project" | "bank";
  banks?: Array<{ bank: string; tempo?: number; volume?: number; protect?: boolean }>;
  name?: string;
}

const bankIndex = (b: string) => {
  const k = BANKS.indexOf(b.toUpperCase());
  if (k < 0 || b.length !== 1) throw new RangeError(`bank must be A-J, got "${b}"`);
  return k;
};
const tempoOk = (t: number, what: string) => {
  if (!(t >= 40 && t <= 200)) throw new RangeError(`${what} must be 40-200 BPM, got ${t}`);
  return Math.round(t * 100);
};

/** The intended settings plus the global set-parameters (target FFFF) that get there. */
export function planSettings(cur: ProjectSettings, e: SettingsEdit): { next: ProjectSettings; params: SetParam[]; name?: string } {
  const next: ProjectSettings = structuredClone(cur);
  const params: SetParam[] = [];
  if (e.tempo !== undefined) { params.push({ id: ID_TEMPO, value: tempoOk(e.tempo, "tempo") }); next.tempo = Math.round(e.tempo * 100) / 100; }
  if (e.tempoSelect !== undefined) { params.push({ id: ID_TEMPO_SELECT, value: e.tempoSelect === "project" ? 1 : 0 }); next.tempoSelect = e.tempoSelect; }
  for (const b of e.banks ?? []) {
    const k = bankIndex(b.bank);
    if (b.tempo !== undefined) { params.push({ id: ID_BANK_TEMPO + k, value: tempoOk(b.tempo, `bank ${b.bank} tempo`) }); next.banks[k]!.tempo = Math.round(b.tempo * 100) / 100; }
    if (b.volume !== undefined) {
      if (!(Number.isInteger(b.volume) && b.volume >= 0 && b.volume <= 127)) throw new RangeError(`bank volume must be 0-127, got ${b.volume}`);
      params.push({ id: ID_BANK_VOLUME + k, value: 127 - b.volume });
      next.banks[k]!.volume = b.volume;
    }
    if (b.protect !== undefined) { params.push({ id: ID_BANK_PROTECT + k, value: b.protect ? 1 : 0 }); next.banks[k]!.protect = b.protect; }
  }
  let name: string | undefined;
  if (e.name !== undefined) { name = unitName(e.name).slice(0, 32); next.name = name.trimEnd(); }
  return { next, params, name };
}

/** Edits that turn `cur` into `target`. */
export function diffSettings(cur: ProjectSettings, target: ProjectSettings): SettingsEdit {
  const e: SettingsEdit = {};
  if (cur.tempo !== target.tempo) e.tempo = target.tempo;
  if (cur.tempoSelect !== target.tempoSelect) e.tempoSelect = target.tempoSelect;
  const banks = target.banks
    .map((b, k) => {
      const c = cur.banks[k]!;
      const d: { bank: string; tempo?: number; volume?: number; protect?: boolean } = { bank: b.bank };
      if (c.tempo !== b.tempo) d.tempo = b.tempo;
      if (c.volume !== b.volume) d.volume = b.volume;
      if (c.protect !== b.protect) d.protect = b.protect;
      return d;
    })
    .filter((d) => Object.keys(d).length > 1);
  if (banks.length) e.banks = banks;
  if (cur.name !== target.name) e.name = target.name;
  return e;
}
