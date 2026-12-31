/**
 * A pad's parameter block: what channel 5 returns for `9E pad` (`1E pad …`, 327 bytes,
 * little-endian) and what PADCONF.BIN stores per pad (big-endian, split into the pad record,
 * the name table and the chop section). Source: SparkyMK2 docs/re/03-parameters.md
 * ("Pad block", "Per-pad parameters"); facts only, independent implementation.
 *
 * The body after the 3-byte `1E pad:u16` prefix is 81 words:
 *   0..42  fields (0 = SMP size, 1 = Start, 2 = End as byte offsets in the SMP file, 3.. params)
 *   43..48 name, 24 bytes
 *   49..64 chop points 1-16 (frames, -1 = unused)
 *   65..80 more params (66 Groove, 67 Rate, 68 Humanize, 69 id 8D)
 */
import { unitName } from "./pads";

export const BLOCK_LEN = 327;
export const BODY_LEN = 324;
/** The part of the block the host sends back after an import (prefix, fields and name). */
export const IMPORT_BLOCK_LEN = 199;
const NAME_AT = 43 * 4;
const NAME_LEN = 24;
const CHOPS_WORD = 49;

export const PLAY_MODES = ["forward", "reverse", "fwd-pingpong", "rev-pingpong"] as const;
export const CHROMATIC = ["mono", "legato", "poly"] as const;
export const GROOVES = ["off", "8beat <", "8beat <<", "8beat >", "8beat >>", "16beat <", "16beat <<", "16beat >", "16beat >>"] as const;
export const HUMANIZE = ["off", "low", "med", "high"] as const;
export const BUS_FX = ["off", "bus1", "bus2"] as const;

/** One editable number: set-parameter id, body word, accepted range, and how the UI value maps to the wire value. */
interface NumParam { id: number; word: number; min: number; max: number; scale?: number; bool?: boolean; doc: string }

/** Numeric pad parameters settable with `01 id 00 pad value`. */
export const PAD_PARAMS = {
  level: { id: 0x69, word: 3, min: 0, max: 127, doc: "pad level 0-127" },
  gate: { id: 0x6a, word: 4, min: 0, max: 1, bool: true, doc: "gate: sound only while held" },
  loop: { id: 0x6b, word: 5, min: 0, max: 1, bool: true, doc: "loop playback" },
  muteGroup: { id: 0x6d, word: 7, min: 0, max: 10, doc: "mute group 0 (off) - 10" },
  bpmSync: { id: 0x6e, word: 8, min: 0, max: 1, bool: true, doc: "sync to tempo (BPM Sync)" },
  bpm: { id: 0x6f, word: 9, min: 40, max: 200, scale: 100, doc: "the sample's own BPM, 40-200" },
  pitchCoarse: { id: 0x73, word: 13, min: -12, max: 12, doc: "pitch in semitones -12..12 (with vinyl off)" },
  pitchFine: { id: 0x74, word: 14, min: -100, max: 100, doc: "fine pitch in cents -100..100 (with vinyl off)" },
  timeStretch: { id: 0x76, word: 16, min: 50, max: 150, scale: 100, doc: "time stretch percent 50-150" },
  vinyl: { id: 0x77, word: 17, min: 0, max: 1, bool: true, doc: "vinyl mode (pitch and speed together)" },
  balance: { id: 0x78, word: 18, min: 13, max: 115, doc: "pan 13 (left) - 64 (centre) - 115 (right)" },
  padLink: { id: 0x79, word: 19, min: 0, max: 10, doc: "pad link group 0 (off) - 10" },
  roll: { id: 0x7b, word: 21, min: 0, max: 10, doc: "roll rate index 0-10 (2 = 1/4)" },
  attack: { id: 0x7d, word: 22, min: 0, max: 127, doc: "envelope attack 0-127" },
  hold: { id: 0x7e, word: 23, min: 1, max: 100, doc: "envelope hold 1-100" },
  release: { id: 0x7f, word: 24, min: 0, max: 127, doc: "envelope release 0-127" },
  rate: { id: 0x8b, word: 67, min: -7, max: 7, doc: "rate -7..7" },
} satisfies Record<string, NumParam>;

/** Enumerated pad parameters (sent as the 0-based index). */
export const PAD_ENUMS = {
  playMode: { id: 0x75, word: 15, values: PLAY_MODES },
  busFx: { id: 0x7a, word: 20, values: BUS_FX },
  groove: { id: 0x8a, word: 66, values: GROOVES },
  humanize: { id: 0x8c, word: 68, values: HUMANIZE },
} as const;

/**
 * A tempo the unit works out for itself: 90 on a sample just loaded, the sample's own once the project is opened again.
 * It can't be set, so it says nothing about whether a pad is as it was.
 */
const OWN_TEMPO_WORD = 27;
export function settleTempo(b: PadBlock): PadBlock {
  const out = cloneBlock(b);
  if (!isEmpty(b)) setWord(out, OWN_TEMPO_WORD, word(b, PAD_PARAMS.bpm.word));
  return out;
}

export const ID_FLAGS = 0x70;
export const WORD_FLAGS = 10;
export const FLAG_FIXED_VELOCITY = 1;
export const FLAG_LEGATO = 8;
export const FLAG_POLY = 16;
export const FLAG_ONE_SHOT = 32;
export const ID_START = 0x67, ID_END = 0x68, ID_LOOP_TOP = 0x71, ID_72 = 0x72;
export const WORD_LOOP_TOP = 11;
export const ID_CHOP0 = 0x8e;

export type PadParamName = keyof typeof PAD_PARAMS;
export type PadEnumName = keyof typeof PAD_ENUMS;

export interface PadBlock {
  pad: number;
  /** 324 bytes, little-endian words, as on the wire. */
  body: Uint8Array;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
export const word = (b: PadBlock, k: number) => view(b.body).getInt32(k * 4, true);
export const setWord = (b: PadBlock, k: number, v: number) => view(b.body).setInt32(k * 4, v | 0, true);

export function emptyBlock(pad: number): PadBlock {
  const b: PadBlock = { pad, body: new Uint8Array(BODY_LEN) };
  setName(b, "");
  for (let i = 0; i < 16; i++) setWord(b, CHOPS_WORD + i, -1);
  return b;
}

export function parseBlock(p: Uint8Array): PadBlock {
  if (p.length < BLOCK_LEN || p[0] !== 0x1e) throw new Error(`not a pad block (${p.length} bytes)`);
  return { pad: view(p).getUint16(1, true), body: p.slice(3, BLOCK_LEN) };
}

export function encodeBlock(b: PadBlock, length = BLOCK_LEN): Uint8Array {
  const out = new Uint8Array(BLOCK_LEN);
  out[0] = 0x1e;
  view(out).setUint16(1, b.pad, true);
  out.set(b.body, 3);
  return out.slice(0, length);
}

export const cloneBlock = (b: PadBlock): PadBlock => ({ pad: b.pad, body: b.body.slice() });

export function blockName(b: PadBlock): string {
  return new TextDecoder("latin1").decode(b.body.slice(NAME_AT, NAME_AT + NAME_LEN)).replace(/\0.*$/s, "").trimEnd();
}

/** The name as it's stored, all 24 bytes. */
export const rawName = (b: PadBlock): Uint8Array => b.body.slice(NAME_AT, NAME_AT + NAME_LEN);

export function setName(b: PadBlock, name: string): void {
  const n = new Uint8Array(NAME_LEN).fill(0x20);
  n.set(new TextEncoder().encode(unitName(name).slice(0, NAME_LEN - 1)));
  n[NAME_LEN - 1] = 0;
  b.body.set(n, NAME_AT);
}

export const sampleBytes = (b: PadBlock) => word(b, 0) >>> 0;
export const isEmpty = (b: PadBlock) => sampleBytes(b) === 0;
export const chops = (b: PadBlock) => Array.from({ length: 16 }, (_, i) => word(b, CHOPS_WORD + i));
export const chopWord = (i: number) => CHOPS_WORD + i;

/** Byte offset in the SMP file <-> sample frame. */
export const bytesToFrames = (bytes: number, channels: number) => Math.max(0, Math.round(((bytes >>> 0) - 512) / (2 * channels)));
export const framesToBytes = (frames: number, channels: number) => 512 + frames * 2 * channels;

/** A readable view of a pad, for agents and for diffs in the history. */
export function describeBlock(b: PadBlock, channels: number | null): Record<string, unknown> {
  if (isEmpty(b)) return { empty: true, name: blockName(b) || undefined };
  const ch = channels ?? 2;
  const out: Record<string, unknown> = { empty: false, name: blockName(b) };
  if (channels) out.channels = channels;
  const frames = bytesToFrames(sampleBytes(b), ch);
  out.lengthFrames = frames;
  out.seconds = Math.round((frames / 48000) * 1000) / 1000;
  out.start = bytesToFrames(word(b, 1), ch);
  out.end = bytesToFrames(word(b, 2), ch);
  out.loopTop = bytesToFrames(word(b, WORD_LOOP_TOP), ch);
  for (const [name, p] of Object.entries(PAD_PARAMS) as Array<[string, NumParam]>) {
    const v = word(b, p.word);
    out[name] = p.bool ? v !== 0 : p.scale ? v / p.scale : v;
  }
  for (const [name, p] of Object.entries(PAD_ENUMS)) out[name] = p.values[word(b, p.word)] ?? word(b, p.word);
  const f = word(b, WORD_FLAGS);
  out.fixedVelocity = !!(f & FLAG_FIXED_VELOCITY);
  out.oneShot = !!(f & FLAG_ONE_SHOT);
  out.chromatic = f & FLAG_POLY ? "poly" : f & FLAG_LEGATO ? "legato" : "mono";
  out.chops = chops(b).filter((c) => c >= 0);
  return out;
}

/** Defaults for a freshly imported pad. A best guess at what the unit uses; the unit's own block is re-read after the import. */
export function newSampleBlock(pad: number, smpSize: number, name: string, opts: { bpm?: number; keep?: PadBlock } = {}): PadBlock {
  const b = opts.keep && !isEmpty(opts.keep) ? cloneBlock(opts.keep) : emptyBlock(pad);
  b.pad = pad;
  if (!opts.keep || isEmpty(opts.keep)) {
    setWord(b, PAD_PARAMS.level.word, 127);
    setWord(b, 6, 1);
    setWord(b, PAD_PARAMS.timeStretch.word, 10000);
    setWord(b, PAD_PARAMS.balance.word, 64);
    setWord(b, PAD_PARAMS.hold.word, 100);
    setWord(b, PAD_PARAMS.release.word, 0);
    setWord(b, PAD_PARAMS.bpm.word, 12000);
  }
  setWord(b, 0, smpSize);
  setWord(b, 1, 512);
  setWord(b, 2, smpSize);
  setWord(b, WORD_LOOP_TOP, 512);
  for (let i = 0; i < 16; i++) setWord(b, CHOPS_WORD + i, -1);
  if (opts.bpm) setWord(b, PAD_PARAMS.bpm.word, Math.round(opts.bpm * 100));
  setName(b, name);
  return b;
}

// ---------------------------------------------------------------- PADCONF.BIN (big-endian)

export const PADCONF_RECORDS = 0xa0;
export const PAD_RECORD = 172;
export const PADCONF_NAMES = PADCONF_RECORDS + 160 * PAD_RECORD; // 0x6C20
export const PADCONF_CHOPS = PADCONF_NAMES + 160 * NAME_LEN; // 0x7B20

/** Read pad `pad` out of a version-3 PADCONF.BIN. */
export function blockFromPadconf(conf: Uint8Array, pad: number): PadBlock {
  const b = emptyBlock(pad);
  const v = view(conf);
  const rec = PADCONF_RECORDS + pad * PAD_RECORD;
  if (rec + PAD_RECORD <= conf.length) for (let k = 0; k < 43; k++) setWord(b, k, v.getInt32(rec + 4 * k, false));
  const nm = PADCONF_NAMES + pad * NAME_LEN;
  if (nm + NAME_LEN <= conf.length) b.body.set(conf.slice(nm, nm + NAME_LEN), NAME_AT);
  const ch = PADCONF_CHOPS + pad * 128;
  if (ch + 128 <= conf.length) for (let k = 0; k < 32; k++) setWord(b, CHOPS_WORD + k, v.getInt32(ch + 4 * k, false));
  return b;
}

/** Write a block back into a version-3 PADCONF.BIN (in place). */
export function blockToPadconf(conf: Uint8Array, b: PadBlock): void {
  const v = view(conf);
  const rec = PADCONF_RECORDS + b.pad * PAD_RECORD;
  for (let k = 0; k < 43; k++) v.setInt32(rec + 4 * k, word(b, k), false);
  conf.set(b.body.slice(NAME_AT, NAME_AT + NAME_LEN), PADCONF_NAMES + b.pad * NAME_LEN);
  const ch = PADCONF_CHOPS + b.pad * 128;
  if (ch + 128 <= conf.length) for (let k = 0; k < 32; k++) v.setInt32(ch + 4 * k, word(b, CHOPS_WORD + k), false);
}

// ---------------------------------------------------------------- edits

/** What an agent can change on a pad (UI units: frames, BPM, percent, names of enum values). */
export interface PadEdit {
  name?: string;
  level?: number; gate?: boolean; loop?: boolean; muteGroup?: number; bpmSync?: boolean; bpm?: number;
  pitchCoarse?: number; pitchFine?: number; timeStretch?: number; vinyl?: boolean; balance?: number;
  padLink?: number; roll?: number; attack?: number; hold?: number; release?: number; rate?: number;
  playMode?: (typeof PLAY_MODES)[number]; busFx?: (typeof BUS_FX)[number]; groove?: (typeof GROOVES)[number]; humanize?: (typeof HUMANIZE)[number];
  fixedVelocity?: boolean; oneShot?: boolean; chromatic?: (typeof CHROMATIC)[number];
  start?: number; end?: number; loopTop?: number;
  chops?: number[];
}

/** A set-parameter on the wire. */
export interface SetParam { id: number; value: number }

/** Apply an edit to a copy of the block (so the history knows the intended result) and list the set-parameters that do it. */
export function planEdit(cur: PadBlock, e: PadEdit, channels: number): { next: PadBlock; params: SetParam[]; name?: string } {
  const next = cloneBlock(cur);
  const params: SetParam[] = [];
  const set = (id: number, k: number, wire: number, stored = wire) => { setWord(next, k, stored); params.push({ id, value: wire }); };
  for (const [name, p] of Object.entries(PAD_PARAMS) as Array<[PadParamName, NumParam]>) {
    const v = e[name];
    if (v === undefined) continue;
    const n = typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
    if (!Number.isFinite(n) || n < p.min || n > p.max) throw new RangeError(`${name} must be ${p.min}..${p.max}, got ${v}`);
    const wire = Math.round(p.scale ? n * p.scale : n);
    set(p.id, p.word, wire, name === "loop" && wire ? 0x7fffffff : wire);
  }
  for (const [name, p] of Object.entries(PAD_ENUMS) as Array<[PadEnumName, (typeof PAD_ENUMS)[PadEnumName]]>) {
    const v = e[name];
    if (v === undefined) continue;
    const i = (p.values as readonly string[]).indexOf(v);
    if (i < 0) throw new RangeError(`${name} must be one of ${p.values.join(", ")}`);
    set(p.id, p.word, i);
  }
  if (e.fixedVelocity !== undefined || e.oneShot !== undefined || e.chromatic !== undefined) {
    let f = word(cur, WORD_FLAGS);
    if (e.fixedVelocity !== undefined) f = e.fixedVelocity ? f | FLAG_FIXED_VELOCITY : f & ~FLAG_FIXED_VELOCITY;
    if (e.chromatic !== undefined) f = (f & ~(FLAG_LEGATO | FLAG_POLY)) | (e.chromatic === "legato" ? FLAG_LEGATO : e.chromatic === "poly" ? FLAG_POLY : 0);
    if (e.oneShot !== undefined) f = e.oneShot ? f | FLAG_ONE_SHOT : f & ~FLAG_ONE_SHOT;
    set(ID_FLAGS, WORD_FLAGS, f);
    // The official app also clears Gate, Loop and 72 when One Shot goes on.
    if (e.oneShot) { set(PAD_PARAMS.gate.id, PAD_PARAMS.gate.word, 0); set(PAD_PARAMS.loop.id, PAD_PARAMS.loop.word, 0); set(ID_72, 12, 0); }
  }
  const frames = bytesToFrames(sampleBytes(cur), channels);
  const marker = (v: number | undefined, id: number, k: number, what: string) => {
    if (v === undefined) return;
    if (!Number.isInteger(v) || v < 0 || v > frames) throw new RangeError(`${what} must be a frame 0..${frames}, got ${v}`);
    set(id, k, v, framesToBytes(v, channels));
  };
  marker(e.start, ID_START, 1, "start");
  marker(e.end, ID_END, 2, "end");
  marker(e.loopTop, ID_LOOP_TOP, WORD_LOOP_TOP, "loopTop");
  // The unit plays from start to end, so one given past the other leaves nothing to play.
  const start = bytesToFrames(word(next, 1), channels), end = bytesToFrames(word(next, 2), channels);
  if ((e.start !== undefined || e.end !== undefined) && (e.end !== undefined || end > 0) && start >= end) throw new RangeError(`start (${start}) has to come before end (${end}). Give both to move them together`);
  if (e.chops) {
    if (e.chops.length > 16) throw new RangeError("at most 16 chop points");
    const list = [...e.chops].sort((a, b) => a - b);
    for (let i = 0; i < 16; i++) {
      const v = list[i] ?? -1;
      if (v !== -1 && (!Number.isInteger(v) || v < 0 || v > frames)) throw new RangeError(`chop points must be frames 0..${frames}`);
      set(ID_CHOP0 + i, CHOPS_WORD + i, v);
    }
  }
  let name: string | undefined;
  if (e.name !== undefined) { name = unitName(e.name).slice(0, NAME_LEN - 1); setName(next, name); }
  return { next, params, name };
}

/** The set-parameters (and name) that turn `cur` into `target`, for undo/redo of parameter edits. */
export function diffBlocks(cur: PadBlock, target: PadBlock, channels: number): { params: SetParam[]; name?: string } {
  const params: SetParam[] = [];
  const differs = (k: number) => word(cur, k) !== word(target, k);
  for (const p of Object.values(PAD_PARAMS) as NumParam[]) {
    if (p.bool ? (word(cur, p.word) !== 0) !== (word(target, p.word) !== 0) : differs(p.word)) params.push({ id: p.id, value: p.bool ? (word(target, p.word) ? 1 : 0) : word(target, p.word) });
  }
  for (const p of Object.values(PAD_ENUMS)) if (differs(p.word)) params.push({ id: p.id, value: word(target, p.word) });
  if (differs(WORD_FLAGS)) params.push({ id: ID_FLAGS, value: word(target, WORD_FLAGS) });
  if (differs(12)) params.push({ id: ID_72, value: word(target, 12) });
  for (const [id, k] of [[ID_START, 1], [ID_END, 2], [ID_LOOP_TOP, WORD_LOOP_TOP]] as const) {
    if (differs(k)) params.push({ id, value: bytesToFrames(word(target, k), channels) });
  }
  for (let i = 0; i < 16; i++) if (differs(CHOPS_WORD + i)) params.push({ id: ID_CHOP0 + i, value: word(target, CHOPS_WORD + i) });
  const name = blockName(cur) !== blockName(target) ? blockName(target) : undefined;
  return { params, name };
}

/** Which body word a set-parameter id lands in (for the simulated unit). */
export function wordForParam(id: number): number | undefined {
  for (const p of Object.values(PAD_PARAMS) as NumParam[]) if (p.id === id) return p.word;
  for (const p of Object.values(PAD_ENUMS)) if (p.id === id) return p.word;
  if (id === ID_FLAGS) return WORD_FLAGS;
  if (id === ID_72) return 12;
  if (id === ID_START) return 1;
  if (id === ID_END) return 2;
  if (id === ID_LOOP_TOP) return WORD_LOOP_TOP;
  if (id >= ID_CHOP0 && id < ID_CHOP0 + 16) return CHOPS_WORD + id - ID_CHOP0;
  return undefined;
}
