/** Channel 5: control and parameters. Source: SparkyMK2 docs/re/01-transport.md, 03-parameters.md. */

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
