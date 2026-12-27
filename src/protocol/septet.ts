/**
 * The file API's 5-septet integers: a value of up to 35 bits, sent big-endian, 7 bits
 * per byte. Signed values are sign-extended to 35 bits, so -1 is `7F 7F 7F 7F 7F`.
 * The top bits of the first septet double as flags on length fields.
 */
export const SEPTET_LEN = 5;
/** Bit 34: last chunk of a write batch, or last data reply of a read. */
export const FLAG_LAST = 0x40;
/** Bit 33: a read larger than one chunk. */
export const FLAG_MULTI = 0x20;

const TWO_35 = 2 ** 35;
const TWO_32 = 2 ** 32;

export function encodeSeptets(value: number): number[] {
  if (!Number.isInteger(value)) throw new RangeError(`not an integer: ${value}`);
  // Signed 32-bit values are sign-extended to 35 bits.
  let raw = value < 0 ? TWO_35 + value : value;
  if (raw < 0 || raw >= TWO_35) throw new RangeError(`out of range: ${value}`);
  const out = new Array<number>(SEPTET_LEN);
  for (let i = SEPTET_LEN - 1; i >= 0; i--) {
    out[i] = raw % 128;
    raw = Math.floor(raw / 128);
  }
  return out;
}

/** A length field with flag bits OR'ed into the first septet. */
export function encodeLength(value: number, flags = 0): number[] {
  if (value < 0 || value >= TWO_32) throw new RangeError(`bad length: ${value}`);
  const out = encodeSeptets(value);
  out[0] = out[0]! | flags;
  return out;
}

export interface Septets {
  /** Low 32 bits as a signed integer (handles, results, -1 on failure). */
  signed: number;
  /** Low 32 bits as an unsigned integer (lengths, offsets). */
  unsigned: number;
  /** Bits 32-34, where the flags live. */
  high: number;
}

export function decodeSeptets(bytes: Uint8Array, offset = 0): Septets {
  if (offset + SEPTET_LEN > bytes.length) throw new RangeError("truncated septets");
  let raw = 0;
  for (let i = 0; i < SEPTET_LEN; i++) {
    const b = bytes[offset + i]!;
    if (b & 0x80) throw new RangeError(`bad septet byte 0x${b.toString(16)}`);
    raw = raw * 128 + b;
  }
  const unsigned = raw % TWO_32;
  const high = Math.floor(raw / TWO_32);
  const signed = unsigned >= 2 ** 31 ? unsigned - TWO_32 : unsigned;
  return { signed, unsigned, high };
}

export function isLast(s: Septets): boolean {
  return (s.high & 0b100) !== 0;
}
