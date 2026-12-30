/**
 * `DOOMOS/BINDINGS.DAT`: which pads of a project hold a DOOM OS instrument, and with what settings (docs/doom-os-bindings.md).
 * A 12-byte header, then 84-byte records, little-endian. Records that aren't instruments (parameter locks, tracks) are
 * kept byte for byte.
 */
import { projectDir } from "./pads";

const HEADER = 12, RECORD = 84, NAME = 24, SETTINGS = 10;
const MAGIC = "DENG", VERSION = 1;
/** The instrument types of DOOM OS 0.7. A record of another type is one we don't know, and is left alone. */
export const INSTRUMENT_TYPES = ["KICK", "BASS", "HATS", "SNAR", "CLAP", "FMOP", "WAVE", "MALT", "PERC", "SYNT", "BD08", "BD09", "SD08", "SD09", "CP08", "TM08", "TM09", "RS08", "CB08", "MA08"] as const;
export type InstrumentType = (typeof INSTRUMENT_TYPES)[number];

/** An instrument on a pad. */
export interface Binding {
  pad: number;
  type: InstrumentType;
  settings: number[];
  /** The pad's sample file, in bytes, and its name, all 24 bytes of it. If either isn't what the pad has, DOOM OS leaves the instrument off. */
  sampleBytes: number;
  name: Uint8Array;
  /** DOOM OS gives a record with 0 an ID of its own once it's linked to its pad. */
  id: number;
}

export interface Bindings { instruments: Binding[]; others: Uint8Array[] }

/** An instrument's record as it is in the file, and back. */
export const encodeBinding = (i: Binding): Uint8Array => record(i);
export const decodeBinding = (raw: Uint8Array): Binding | null => instrumentIn(raw);

export const bindingsPath = (project1: number) => `${projectDir(project1)}/DOOMOS/BINDINGS.DAT`;

const ascii = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** Fails on anything it doesn't know, so that a newer DOOM OS's file is never written over. */
export function parseBindings(b: Uint8Array): Bindings {
  if (b.length < HEADER || ascii(b.subarray(0, 4)) !== MAGIC) throw new Error("DOOM OS's instrument file isn't in a form 404-agent knows");
  const v = view(b), version = v.getUint32(4, true), size = v.getUint32(8, true);
  if (version !== VERSION || size !== RECORD || (b.length - HEADER) % RECORD) throw new Error(`DOOM OS's instrument file is version ${version} with records of ${size} bytes, which 404-agent doesn't know. It needs an update`);
  const out: Bindings = { instruments: [], others: [] };
  for (let at = HEADER; at < b.length; at += RECORD) {
    const raw = b.slice(at, at + RECORD), instrument = instrumentIn(raw);
    if (instrument) out.instruments.push(instrument);
    else out.others.push(raw);
  }
  return out;
}

function instrumentIn(raw: Uint8Array): Binding | null {
  const r = view(raw), type = ascii(raw.subarray(4, 8)) as InstrumentType, count = raw[1]!;
  if (!INSTRUMENT_TYPES.includes(type) || raw[0]! > 159 || count > SETTINGS) return null;
  return {
    pad: raw[0]!, type, sampleBytes: r.getUint32(12, true), name: raw.slice(16, 16 + NAME),
    settings: Array.from({ length: count }, (_, i) => r.getUint32(40 + 4 * i, true)), id: r.getUint32(80, true),
  };
}

export function buildBindings(b: Bindings): Uint8Array {
  const out = new Uint8Array(HEADER + RECORD * (b.instruments.length + b.others.length)), v = view(out);
  out.set(new TextEncoder().encode(MAGIC));
  v.setUint32(4, VERSION, true);
  v.setUint32(8, RECORD, true);
  [...[...b.instruments].sort((x, y) => x.pad - y.pad).map(record), ...b.others].forEach((r, i) => out.set(r, HEADER + RECORD * i));
  return out;
}

function record(i: Binding): Uint8Array {
  const raw = new Uint8Array(RECORD), v = view(raw);
  raw[0] = i.pad;
  raw[1] = i.settings.length;
  raw.set(new TextEncoder().encode(i.type), 4);
  // Frames of 16-bit mono, after the sample file's 512-byte header.
  v.setUint32(8, (i.sampleBytes - 512) / 2, true);
  v.setUint32(12, i.sampleBytes, true);
  raw.set(i.name.subarray(0, NAME), 16);
  i.settings.forEach((s, k) => v.setUint32(40 + 4 * k, s, true));
  v.setUint32(80, i.id, true);
  return raw;
}
