/**
 * Framing for the SP-404MKII's USB serial link (CDC-ACM, 921600 8N1).
 *
 * Short message (kind 0x12): 12 bytes, up to 7 payload bytes at offset 4, length at byte 11.
 * Long message (kind 0x13): 16-byte header, u32 LE payload length at offset 12, payload.
 * Each direction is a byte stream; messages can be split across or packed within
 * USB transfers. Source: SparkyMK2 docs/re/01-transport.md.
 */
export const KIND_SHORT = 0x12;
export const KIND_LONG = 0x13;
export const ADDR_HOST = 0x60;
export const ADDR_DEVICE = 0xe0;
export const SHORT_LEN = 12;
export const SHORT_MAX = 7;
export const LONG_HEADER_LEN = 16;
export const CH_CONTROL = 0x05;
export const CH_FILE = 0x06;
const MAX_PAYLOAD = 1 << 24;

export interface Message {
  source: number;
  destination: number;
  channel: number;
  short: boolean;
  payload: Uint8Array;
}

export function shortMessage(channel: number, payload: ArrayLike<number>, from = ADDR_HOST): Message {
  if (payload.length > SHORT_MAX) throw new RangeError(`short payload of ${payload.length} bytes`);
  return { source: from, destination: from === ADDR_HOST ? ADDR_DEVICE : ADDR_HOST, channel, short: true, payload: Uint8Array.from(payload) };
}

export function longMessage(channel: number, payload: ArrayLike<number>, from = ADDR_HOST): Message {
  return { source: from, destination: from === ADDR_HOST ? ADDR_DEVICE : ADDR_HOST, channel, short: false, payload: Uint8Array.from(payload) };
}

export function encodeMessage(m: Message): Uint8Array {
  if (m.short) {
    const out = new Uint8Array(SHORT_LEN);
    out.set([KIND_SHORT, m.source, m.destination, m.channel]);
    out.set(m.payload, 4);
    out[11] = m.payload.length;
    return out;
  }
  const out = new Uint8Array(LONG_HEADER_LEN + m.payload.length);
  out.set([KIND_LONG, m.source, m.destination, m.channel]);
  new DataView(out.buffer).setUint32(12, m.payload.length, true);
  out.set(m.payload, LONG_HEADER_LEN);
  return out;
}

/** Incremental decoder: push bytes as they arrive, pull whole messages out. */
export class Deframer {
  private buf = new Uint8Array(0);
  skipped = 0;

  push(bytes: Uint8Array): void {
    const next = new Uint8Array(this.buf.length + bytes.length);
    next.set(this.buf);
    next.set(bytes, this.buf.length);
    this.buf = next;
  }

  next(): Message | undefined {
    for (;;) {
      if (this.buf.length === 0) return undefined;
      const kind = this.buf[0];
      if (kind === KIND_SHORT) {
        if (this.buf.length < SHORT_LEN) return undefined;
        const len = Math.min(this.buf[11]!, SHORT_MAX);
        const m: Message = {
          source: this.buf[1]!, destination: this.buf[2]!, channel: this.buf[3]!, short: true,
          payload: this.buf.slice(4, 4 + len),
        };
        this.buf = this.buf.slice(SHORT_LEN);
        return m;
      }
      if (kind === KIND_LONG) {
        if (this.buf.length < LONG_HEADER_LEN) return undefined;
        const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(12, true);
        if (len > MAX_PAYLOAD) { this.skip(); continue; }
        if (this.buf.length < LONG_HEADER_LEN + len) return undefined;
        const m: Message = {
          source: this.buf[1]!, destination: this.buf[2]!, channel: this.buf[3]!, short: false,
          payload: this.buf.slice(LONG_HEADER_LEN, LONG_HEADER_LEN + len),
        };
        this.buf = this.buf.slice(LONG_HEADER_LEN + len);
        return m;
      }
      this.skip();
    }
  }

  *drain(): Generator<Message> {
    for (let m = this.next(); m; m = this.next()) yield m;
  }

  private skip(): void {
    this.buf = this.buf.slice(1);
    this.skipped++;
  }
}
