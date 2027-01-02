/**
 * Channel 6: the remote file API. Payloads are SysEx-shaped `F0 41 7A <cmd> … F7`.
 * Requests are cmd 0x03; the device answers with status (0x7A) or data (0x02).
 * Source: SparkyMK2 docs/re/01-transport.md (facts only; this is an independent implementation).
 */
import { decodeSeptets, encodeLength, encodeSeptets, FLAG_LAST, FLAG_MULTI, isLast, SEPTET_LEN } from "./septet";

/** Device's own storage (projects live here). */
export const DEVICE_ROOT = "/SP404REMOTE//";
/** Prefix we use for the SD card in tool paths. */
export const CARD_PREFIX = "SD:";
export const CHUNK = 0x5000; // 20480
export const WRITE_BATCH = 15;

const HEAD = [0xf0, 0x41, 0x7a];
const END = 0xf7;
export const CMD_REQUEST = 0x03;
export const CMD_STATUS = 0x7a;
export const CMD_DATA = 0x02;
export const CMD_ACK = 0x7c;

export const Op = {
  Open: 0x00, Close: 0x03, Read: 0x04, Write: 0x06, Seek: 0x07, Mkdir: 0x09, Unlink: 0x0a,
  Rmdir: 0x0b, OpenDir: 0x0c, CloseDir: 0x0d, ReadDir: 0x0e, Stat: 0x12, FStat: 0x13,
  Rename: 0x17, FreeKb: 0x18,
} as const;
export type OpCode = (typeof Op)[keyof typeof Op];

export const OpenFlags = { ReadOnly: 0, CreateTruncateReadWrite: 0x602 } as const;

/**
 * Map a tool path to a device path. Plain paths (`ROLAND/SP-404MKII/PROJECT_01`) address the
 * device's own storage; `SD:IMPORT/x.wav` addresses the SD card.
 */
export function remotePath(path: string): string {
  if (path.startsWith(DEVICE_ROOT)) return path;
  if (path.startsWith(CARD_PREFIX)) return "/" + path.slice(CARD_PREFIX.length).replace(/^[\\/]+/, "");
  return DEVICE_ROOT + "/" + path.replace(/^[\\/]+/, "");
}

function request(op: number, first: number[], second: number[], tail: ArrayLike<number>): Uint8Array {
  return Uint8Array.from([...HEAD, CMD_REQUEST, op, ...first, ...second, ...Array.from(tail), END]);
}

function pathBytes(path: string): number[] {
  return [...new TextEncoder().encode(remotePath(path)), 0];
}

function pathRequest(op: number, first: number, path: string): Uint8Array {
  const p = pathBytes(path);
  return request(op, encodeSeptets(first), encodeSeptets(p.length), p);
}

function handleRequest(op: number, handle: number, arg: number[]): Uint8Array {
  return request(op, encodeSeptets(handle), arg, [0]);
}

export const req = {
  open: (path: string, flags: number) => pathRequest(Op.Open, flags, path),
  close: (h: number) => handleRequest(Op.Close, h, encodeSeptets(0)),
  read: (h: number, count: number) => handleRequest(Op.Read, h, encodeLength(count, count > CHUNK ? FLAG_MULTI : 0)),
  write: (h: number, data: Uint8Array, lastInBatch: boolean) =>
    request(Op.Write, encodeSeptets(h), encodeLength(data.length, lastInBatch ? FLAG_LAST : 0), data),
  seek: (h: number, offset: number) => handleRequest(Op.Seek, h, encodeSeptets(offset)),
  fstat: (h: number) => handleRequest(Op.FStat, h, encodeSeptets(0)),
  stat: (path: string) => pathRequest(Op.Stat, 0, path),
  unlink: (path: string) => pathRequest(Op.Unlink, 0, path),
  mkdir: (path: string) => pathRequest(Op.Mkdir, 0, path),
  rmdir: (path: string) => pathRequest(Op.Rmdir, 0, path),
  opendir: (path: string) => pathRequest(Op.OpenDir, 0, path),
  readdir: (h: number) => handleRequest(Op.ReadDir, h, encodeSeptets(0)),
  closedir: (h: number) => handleRequest(Op.CloseDir, h, encodeSeptets(0)),
  freeKb: (path: string) => pathRequest(Op.FreeKb, 0, path),
};

export type Reply =
  | { type: "status"; result: number; extra: number }
  | { type: "data"; handle: number; last: boolean; data: Uint8Array }
  | { type: "ack" };

export function isSysex(p: Uint8Array): boolean {
  return p.length >= 5 && p[0] === 0xf0 && p[1] === 0x41 && p[2] === 0x7a && p[p.length - 1] === END;
}

export function parseReply(p: Uint8Array): Reply {
  if (!isSysex(p)) throw new Error("not a file API payload");
  const cmd = p[3];
  if (cmd === CMD_ACK) return { type: "ack" };
  const first = decodeSeptets(p, 4);
  const second = decodeSeptets(p, 4 + SEPTET_LEN);
  if (cmd === CMD_STATUS) return { type: "status", result: first.signed, extra: second.signed };
  if (cmd === CMD_DATA) {
    const start = 4 + 2 * SEPTET_LEN;
    const len = second.unsigned;
    if (start + len > p.length - 1) throw new Error("truncated data reply");
    return { type: "data", handle: first.signed, last: isLast(second), data: p.slice(start, start + len) };
  }
  throw new Error(`unexpected file API command 0x${cmd!.toString(16)}`);
}

/** Parsed request, used by the fake device. */
export interface ParsedRequest { op: number; first: number; second: number; secondHigh: number; tail: Uint8Array }

export function parseRequest(p: Uint8Array): ParsedRequest {
  if (!isSysex(p) || p[3] !== CMD_REQUEST) throw new Error("not a file API request");
  const first = decodeSeptets(p, 5);
  const second = decodeSeptets(p, 5 + SEPTET_LEN);
  return { op: p[4]!, first: first.signed, second: second.unsigned, secondHigh: second.high, tail: p.slice(5 + 2 * SEPTET_LEN, p.length - 1) };
}

export function statusReply(result: number, extra = 0): Uint8Array {
  return Uint8Array.from([...HEAD, CMD_STATUS, ...encodeSeptets(result), ...encodeSeptets(extra), END]);
}

export function dataReply(handle: number, data: Uint8Array, last = true): Uint8Array {
  return Uint8Array.from([...HEAD, CMD_DATA, ...encodeSeptets(handle), ...encodeLength(data.length, last ? FLAG_LAST : 0), ...data, END]);
}

/** The two answers to a request from the unit, which it makes when it writes to a file on the host. */
export const HOST_ACK = [...HEAD, CMD_ACK, 0x00, END];
export const hostReply = (result: number) => statusReply(result, -1);

export interface Stat { mode: number; size: number; isDir: boolean }

export function parseStat(d: Uint8Array): Stat {
  if (d.length < 8) throw new Error("truncated stat");
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const mode = v.getUint32(0, true);
  return { mode, size: v.getUint32(4, true), isDir: (mode & 0xf000) === 0x4000 };
}

export function encodeStat(size: number, isDir: boolean): Uint8Array {
  const out = new Uint8Array(8);
  const v = new DataView(out.buffer);
  v.setUint32(0, isDir ? 0x41ff : 0x81ff, true);
  v.setUint32(4, size, true);
  return out;
}

export interface DirEntry { name: string; isDir: boolean }

export function parseDirEntry(d: Uint8Array): DirEntry {
  if (d.length < 6) throw new Error("truncated dir entry");
  const len = d[4]!;
  return { name: new TextDecoder().decode(d.slice(6, 6 + len)), isDir: d[5] === 4 };
}

export function encodeDirEntry(name: string, isDir: boolean): Uint8Array {
  const n = new TextEncoder().encode(name);
  return Uint8Array.from([0, 0, 0, 0, n.length, isDir ? 4 : 8, ...n, 0]);
}
