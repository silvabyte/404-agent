/**
 * `PADCONF.BIN`: project settings, pad records and pad names, big-endian.
 * Version 3 is 52000 bytes, version 2 (older firmware) 31488. Source: SparkyMK2 docs/re/02-files.md.
 * Live pad and project state is read over channel 5 (padblock.ts, project.ts); this file is
 * the persisted copy and can lag behind it.
 */
import { decodeSettings, defaultName, SETTINGS_WORDS, type ProjectSettings } from "./project";
import { blockToPadconf, emptyBlock, type PadBlock } from "./padblock";

export interface ProjectConf {
  version: number;
  name: string | null;
  /** Project tempo in BPM. */
  tempo: number;
  tempoSelect: "project" | "bank";
  bankTempos: number[];
  /** Pad names, index 0 = A1; empty string for unnamed pads. */
  padNames: string[];
}

const SETTINGS = 0x10;
const RECORDS = 0xa0;
const PAD_RECORD = 172;
const NAME_LEN = 24;

export function parsePadconf(b: Uint8Array): ProjectConf {
  const ascii = new TextDecoder("latin1");
  if (ascii.decode(b.slice(0, 4)) !== "RFPD") throw new Error("not a PADCONF.BIN (missing RFPD)");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const version = b[8]!;
  const word = (i: number) => v.getUint32(SETTINGS + 4 * i, false);
  const w0 = word(0);
  // Word 12 + bank: bit 0 = bank protect, bits 1-16 = bank tempo x 100.
  const bankTempos = Array.from({ length: 10 }, (_, k) => ((word(12 + k) >>> 1) & 0xffff) / 100);
  const name = version >= 3 ? ascii.decode(b.slice(0x80, 0xa0)).replace(/\0.*$/s, "").trimEnd() : null;
  const recordsAt = version >= 3 ? RECORDS : 0x80;
  const namesAt = recordsAt + 160 * PAD_RECORD;
  const padNames: string[] = [];
  for (let k = 0; k < 160; k++) {
    const at = namesAt + k * NAME_LEN;
    padNames.push(at + NAME_LEN <= b.length ? ascii.decode(b.slice(at, at + NAME_LEN)).replace(/\0.*$/s, "").trimEnd() : "");
  }
  return { version, name, tempo: (w0 & 0xffff) / 100, tempoSelect: w0 & 0x10000 ? "project" : "bank", bankTempos, padNames };
}

/** A project's settings as they were when the unit last left it. */
export function savedSettings(b: Uint8Array, project: number): ProjectSettings {
  const name = parsePadconf(b).name, v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return decodeSettings(project, Array.from({ length: SETTINGS_WORDS }, (_, i) => v.getUint32(SETTINGS + 4 * i, false)), name || defaultName(project));
}

/** Build a minimal version-3 PADCONF.BIN. Used for fixtures and the simulated unit only. */
export function buildPadconf(c: { name: string; tempo: number; padNames: string[]; bankTempo?: number; pads?: PadBlock[] }): Uint8Array {
  const b = new Uint8Array(52000);
  const v = new DataView(b.buffer);
  b.set(new TextEncoder().encode("RFPD"), 0);
  v.setUint32(4, 0xa0, false);
  b[8] = 3;
  v.setUint32(0x0c, 0x7a80, false);
  v.setUint32(SETTINGS, (Math.round(c.tempo * 100) & 0xffff) | 0x10000, false);
  for (let k = 0; k < 10; k++) v.setUint32(SETTINGS + 4 * (12 + k), (Math.round((c.bankTempo ?? c.tempo) * 100) & 0xffff) << 1, false);
  b.set(new TextEncoder().encode(c.name.padEnd(32, " ").slice(0, 32)), 0x80);
  for (let k = 0; k < 160; k++) blockToPadconf(b, emptyBlock(k));
  for (const p of c.pads ?? []) blockToPadconf(b, p);
  const namesAt = RECORDS + 160 * PAD_RECORD;
  c.padNames.forEach((n, k) => {
    if (n && !c.pads?.some((p) => p.pad === k)) b.set(new TextEncoder().encode(n.padEnd(NAME_LEN, " ").slice(0, NAME_LEN - 1)), namesAt + k * NAME_LEN);
  });
  return b;
}
