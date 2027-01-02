/** Channel 5: control and parameters. Source: SparkyMK2 docs/re/01-transport.md, 03-parameters.md. */
import { unitName } from "../formats/pads";

/** Status poll. The app sends it every 500 ms; it also keeps the host session alive. */
export const STATUS_POLL = [0xfe, 0x66, 0x00];
export const selectProject = (proj0: number) => [0x9a, proj0 & 0xff, 0x00];
export const projectSettings = (proj0: number) => [0xfd, proj0 & 0xff, 0x00];

export interface DeviceStatus {
  /** 0-based project. */
  project: number;
  /** 0-based bank (0 = A). */
  bank: number;
  /** 0-based pad within the bank. */
  pad: number;
  /** Frame position of the sounding pad within its file, or null when nothing sounds. */
  position: number | null;
  /** 0 normally, 4 on a settings/menu screen. */
  workingMode: number;
}

export function parseStatus(p: Uint8Array): DeviceStatus | undefined {
  if (p.length < 13 || p[0] !== 0x7e) return undefined;
  const pos = new DataView(p.buffer, p.byteOffset, p.byteLength).getUint32(8, true);
  return { project: p[1]!, bank: p[3]!, pad: p[5]!, position: pos === 0xffffffff ? null : pos, workingMode: p[12]! };
}

export function encodeStatus(s: DeviceStatus): Uint8Array {
  const out = new Uint8Array(19);
  out[0] = 0x7e;
  out[1] = s.project;
  out[3] = s.bank;
  out[5] = s.pad;
  new DataView(out.buffer).setUint32(8, s.position ?? 0xffffffff, true);
  out[12] = s.workingMode;
  return out;
}

/** Device error codes pushed as `32 code:i32`. */
export function parseDeviceError(p: Uint8Array): number | undefined {
  if (p.length < 5 || p[0] !== 0x32) return undefined;
  return new DataView(p.buffer, p.byteOffset, p.byteLength).getInt32(1, true);
}

// ---------------------------------------------------------------- pads and projects
// Source: SparkyMK2 docs/re/03-parameters.md ("Set parameter", "Pad operations", "Project commands").

const u16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const i32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, true); return [...b]; };
export const GLOBAL_TARGET = 0xffff;

/** `01 id 00 target:u16 value:i32`, echoed back by the unit. target = pad index or FFFF. */
export const setParam = (id: number, target: number, value: number) => [0x01, id & 0xff, 0x00, ...u16(target), ...i32(value)];
export const readPadBlock = (pad: number) => [0x9e, ...u16(pad)];
export const setPadName = (pad: number, name: string) => [0x02, ...u16(pad), ...new TextEncoder().encode(unitName(name).slice(0, 23))];
/** Renames the *current* project, whatever `proj0` says. */
export const setProjectName = (proj0: number, name: string) => [0x35, proj0 & 0xff, ...new TextEncoder().encode(unitName(name).slice(0, 32))];
export const deletePad = (pad: number) => [0x91, ...u16(pad), 0x00, 0x00];
export const prepareImport = (pad: number) => [0x91, ...u16(pad), 0x01, 0x00];
export const BEFORE_SAMPLE_WRITE = [0x9d];
export const commitPad = (pad: number) => [0x9f, ...u16(pad)];
export const truncatePad = (pad: number) => [0x98, ...u16(pad)];
export const normalizePad = (pad: number) => [0xa3, ...u16(pad)];
export const emphasisPad = (pad: number) => [0xa9, ...u16(pad), 0, 0, 0, 0];
export const movePad = (src: number, dst: number, mode: 0 | 1) => [0x95, ...u16(src), ...u16(dst), ...u16(mode)];
export const previewStart = (pad: number) => [0x8e, ...u16(pad), 0x7f, 0xff];
export const previewStop = (pad: number) => [0x8f, ...u16(pad), 0x00];
export const bracketBegin = (kind: number) => [0xfb, ...u16(kind)];
export const BRACKET_END = [0xfc, 0x00, 0x00];

/**
 * The unit plays a pattern to itself, silently and in real time, and writes a WAV of it to a file the host serves
 * (SparkyMK2 docs/re/04-patterns.md, "Bounce"). It's the only way to have its sequencer play from here, and so to get a pattern's pitches.
 */
export const RENDER_BEGIN = 1000, RENDER_END = 1001, RENDER_PATTERN = 1003;
export const render = (slot: number, op: number) => [0xb8, ...u16(slot), ...u16(op), 0, 0];
export const isRenderReply = (p: Uint8Array, op: number) => p[0] === 0x38 && p.length >= 5 && (p[3]! | (p[4]! << 8)) === op;
/** `39 slot op handle result`, when it's done: the result, 0 if it worked. */
export const renderResult = (p: Uint8Array): number | undefined => (p[0] === 0x39 && p.length >= 9 ? p[7]! | (p[8]! << 8) : undefined);

/** Global parameters: the selected bank and pad. */
export const ID_BANK = 0x00, ID_PAD = 0x01;

/** Device error codes (pushed as `32 code:i32` after a failed edit). */
export const DEVICE_ERRORS: Record<number, string> = {
  [-1]: "error", 1: "error", 2: "media full", 3: "media protected", 4: "media error", 5: "unsupported format",
  6: "media unformatted", 7: "media damaged", 8: "media ejected", 9: "media busy", [-119]: "the pad is empty",
};
