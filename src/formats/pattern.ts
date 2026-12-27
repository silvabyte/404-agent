/**
 * `PTN/PTNnnnnn.BIN` patterns: a run of 8-byte records, then an end record and a trailer.
 * 480 ticks per quarter note. Source: SparkyMK2 docs/re/04-patterns.md (facts only).
 *
 * Parsing keeps every record so an unmodified pattern serialises byte for byte.
 */
export const PPQ = 480;
const TYPE_END = 0x8c;
const TYPE_FILLER = 0x80;
const TYPE_CC = 0x8e;
const NOTE_BASE = 0x2f;

export interface Note {
  tick: number;
  /** Global pad index, A1 = 0 … J16 = 159. */
  pad: number;
  velocity: number;
  offVelocity: number;
  gate: number;
  /** Raw pitch byte: 0 = plain note, else 13 + semitones with bit 7 for mono. */
  pitch: number;
}

export interface Pattern {
  /** All event records (everything before the end record), raw. */
  records: Uint8Array[];
  end: Uint8Array;
  trailer: Uint8Array;
  /** Bytes after the trailer (never seen, kept anyway). */
  rest: Uint8Array;
}

export function parsePattern(bytes: Uint8Array): Pattern {
  if (bytes.length % 8 !== 0 || bytes.length < 16) throw new Error(`pattern length ${bytes.length} is not a whole number of 8-byte records`);
  const records: Uint8Array[] = [];
  let i = 0;
  for (; i < bytes.length; i += 8) {
    const r = bytes.slice(i, i + 8);
    if (r[1] === TYPE_END) break;
    records.push(r);
  }
  if (i + 16 > bytes.length) throw new Error("pattern has no end record and trailer");
  return { records, end: bytes.slice(i, i + 8), trailer: bytes.slice(i + 8, i + 16), rest: bytes.slice(i + 16) };
}

export function serializePattern(p: Pattern): Uint8Array {
  const out = new Uint8Array((p.records.length + 2) * 8 + p.rest.length);
  p.records.forEach((r, k) => out.set(r, k * 8));
  out.set(p.end, p.records.length * 8);
  out.set(p.trailer, p.records.length * 8 + 8);
  out.set(p.rest, (p.records.length + 2) * 8);
  return out;
}

export function isNoteRecord(r: Uint8Array): boolean {
  return r[1]! >= NOTE_BASE && r[1]! <= 0x7f;
}

export function notes(p: Pattern): Note[] {
  const out: Note[] = [];
  let tick = 0;
  for (const r of p.records) {
    if (isNoteRecord(r)) {
      const idx = r[1]! - NOTE_BASE; // 0..80 within the group
      const group = r[2]! & 0x0f;
      const pad = group * 80 + idx;
      if (idx < 80 && pad < 160) {
        out.push({ tick, pad, velocity: r[4]!, offVelocity: r[5]!, gate: r[6]! | (r[7]! << 8), pitch: r[3]! });
      }
    }
    tick += r[0]!;
  }
  return out;
}

export interface PatternInfo { bars: number; beatsPerBar: number; endTick: number }

const TS_BEATS = [4, 1, 2, 3, 5, 6, 7];

export function info(p: Pattern): PatternInfo {
  const bars = p.trailer[0]!;
  const ts = p.trailer[4]!;
  const beatsPerBar = ts < TS_BEATS.length ? TS_BEATS[ts]! : 4;
  return { bars, beatsPerBar, endTick: bars * beatsPerBar * PPQ };
}

function tsCode(beats: number): number {
  const i = TS_BEATS.indexOf(beats);
  if (i < 0) throw new Error(`unsupported time signature ${beats}/4`);
  return i;
}

/**
 * Build a pattern the way a fresh recording on the unit is laid out: greedy fillers, a
 * leading filler when nothing is on tick 0, off velocity 64, gates cut at the end.
 */
export function buildPattern(input: Array<Partial<Note> & { tick: number; pad: number }>, bars: number, beatsPerBar = 4): Pattern {
  if (!Number.isInteger(bars) || bars < 1 || bars > 64) throw new RangeError(`bars must be 1-64, got ${bars}`);
  const endTick = bars * beatsPerBar * PPQ;
  const sorted = input
    .map((n, order) => ({ n, order }))
    .filter(({ n }) => n.tick >= 0 && n.tick < endTick)
    .sort((a, b) => a.n.tick - b.n.tick || a.order - b.order)
    .map(({ n }) => n);

  type Anchor = { tick: number; bytes: number[] };
  const anchors: Anchor[] = [];
  if (sorted.length === 0 || sorted[0]!.tick > 0) anchors.push({ tick: 0, bytes: [0, TYPE_FILLER, 0, 0, 0, 0, 0, 0] });
  for (const n of sorted) {
    if (!Number.isInteger(n.pad) || n.pad < 0 || n.pad > 159) throw new RangeError(`bad pad ${n.pad}`);
    const group = n.pad >= 80 ? 1 : 0;
    const idx = n.pad - group * 80;
    const vel = clamp(Math.round(n.velocity ?? 127), 1, 127);
    const gate = clamp(Math.round(n.gate ?? PPQ / 4), 1, Math.min(30720, endTick - n.tick));
    anchors.push({ tick: n.tick, bytes: [0, NOTE_BASE + idx, group, n.pitch ?? 0, vel, n.offVelocity ?? 64, gate & 0xff, gate >> 8] });
  }

  const records: Uint8Array[] = [];
  anchors.forEach((a, k) => {
    const next = k + 1 < anchors.length ? anchors[k + 1]!.tick : endTick;
    let gap = next - a.tick;
    const first = Uint8Array.from(a.bytes);
    first[0] = Math.min(gap, 255);
    records.push(first);
    gap -= first[0];
    while (gap > 0) {
      const d = Math.min(gap, 255);
      records.push(Uint8Array.from([d, TYPE_FILLER, 0, 0, 0, 0, 0, 0]));
      gap -= d;
    }
  });
  return {
    records,
    end: Uint8Array.from([0, TYPE_END, 0, 0, 0, 0, 0, 0]),
    trailer: Uint8Array.from([bars, 0, 0, 0, tsCode(beatsPerBar), 0x80, bars, 1]),
    rest: new Uint8Array(0),
  };
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

export { TYPE_CC };
