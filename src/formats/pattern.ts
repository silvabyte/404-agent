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

/**
 * The pitch byte. Notes with the mono bit share the pad's one voice, so each cuts off the one before it. Without it they
 * ring together, as in a chord. A plain note (0) is a voice of its own, so a pad with pitched notes has none.
 */
const PITCH_CENTRE = 13, PITCH_MONO = 0x80;
export const PITCH_RANGE = 12;
export const pitchByte = (semitones: number, mono: boolean) => (PITCH_CENTRE + semitones) | (mono ? PITCH_MONO : 0);
/** Semitones from the pad's own pitch, or null for a plain note. */
export const semitonesOf = (pitch: number): number | null => ((pitch & 0x7f) === 0 ? null : (pitch & 0x7f) - PITCH_CENTRE);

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

/** The pad a note record plays, or -1. */
function padOf(r: Uint8Array): number {
  const idx = r[1]! - NOTE_BASE; // 0..80 within the group
  const pad = (r[2]! & 0x0f) * 80 + idx;
  return idx < 80 && pad < 160 ? pad : -1;
}

export function notes(p: Pattern): Note[] {
  const out: Note[] = [];
  let tick = 0;
  for (const r of p.records) {
    if (isNoteRecord(r)) {
      const pad = padOf(r);
      if (pad >= 0) {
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

  return {
    records: layOut(sorted.map((n) => ({ tick: n.tick, bytes: noteBytes(n, endTick) })), endTick),
    end: Uint8Array.from([0, TYPE_END, 0, 0, 0, 0, 0, 0]),
    trailer: Uint8Array.from([bars, 0, 0, 0, tsCode(beatsPerBar), 0x80, bars, 1]),
    rest: new Uint8Array(0),
  };
}

type NoteIn = Partial<Note> & { tick: number; pad: number };
/** A record and when it happens. Its first byte, the time to the next one, is filled in by layOut. */
interface Event { tick: number; bytes: Uint8Array }

function noteBytes(n: NoteIn, endTick: number): Uint8Array {
  if (!Number.isInteger(n.pad) || n.pad < 0 || n.pad > 159) throw new RangeError(`bad pad ${n.pad}`);
  const group = n.pad >= 80 ? 1 : 0;
  const vel = clamp(Math.round(n.velocity ?? 127), 1, 127);
  const gate = clamp(Math.round(n.gate ?? PPQ / 4), 1, Math.min(30720, endTick - n.tick));
  return Uint8Array.from([0, NOTE_BASE + n.pad - group * 80, group, n.pitch ?? 0, vel, n.offVelocity ?? 64, gate & 0xff, gate >> 8]);
}

/** Records for events in order, with fillers for gaps over 255 ticks. */
function layOut(events: Event[], endTick: number): Uint8Array[] {
  const anchors = events.length && events[0]!.tick === 0 ? events : [{ tick: 0, bytes: Uint8Array.from([0, TYPE_FILLER, 0, 0, 0, 0, 0, 0]) }, ...events];
  const records: Uint8Array[] = [];
  anchors.forEach((a, k) => {
    const next = k + 1 < anchors.length ? anchors[k + 1]!.tick : endTick;
    let gap = next - a.tick;
    const first = a.bytes.slice();
    first[0] = Math.min(gap, 255);
    records.push(first);
    gap -= first[0]!;
    while (gap > 0) {
      const d = Math.min(gap, 255);
      records.push(Uint8Array.from([d, TYPE_FILLER, 0, 0, 0, 0, 0, 0]));
      gap -= d;
    }
  });
  return records;
}

/** Everything in a pattern but the fillers: notes, control changes, and records nobody knows the meaning of. */
function events(p: Pattern): Event[] {
  const out: Event[] = [];
  let tick = 0;
  for (const bytes of p.records) {
    if (bytes[1] !== TYPE_FILLER || bytes.subarray(2).some((b) => b)) out.push({ tick, bytes });
    tick += bytes[0]!;
  }
  return out;
}

/** The same pattern with other events and length. */
function rebuild(p: Pattern, evs: Event[], bars: number): Pattern {
  const old = info(p), endTick = bars * old.beatsPerBar * PPQ;
  const kept = evs.filter((e) => e.tick < endTick).map((e) => {
    if (!isNoteRecord(e.bytes)) return e;
    // Notes end where the pattern does.
    const bytes = e.bytes.slice(), gate = Math.min(bytes[6]! | (bytes[7]! << 8), endTick - e.tick);
    bytes[6] = gate & 0xff; bytes[7] = gate >> 8;
    return { tick: e.tick, bytes };
  });
  const trailer = p.trailer.slice();
  trailer[0] = bars;
  if (trailer[6] === old.bars) trailer[6] = bars;
  return { ...p, records: layOut(kept, endTick), trailer };
}

/** Replace `pads`' notes from tick `from` up to `to` with `add`. The rest stays, down to its timing and effect changes. */
export function editPattern(p: Pattern, e: { bars: number; pads: Set<number>; from: number; to: number; add: NoteIn[] }): Pattern {
  const endTick = e.bars * info(p).beatsPerBar * PPQ;
  const kept = events(p).filter((x) => !(x.tick >= e.from && x.tick < e.to && isNoteRecord(x.bytes) && e.pads.has(padOf(x.bytes))));
  return rebuild(p, [...kept, ...e.add.map((n) => ({ tick: n.tick, bytes: noteBytes(n, endTick) }))].sort((a, b) => a.tick - b.tick), e.bars);
}

/** The pattern `times` in a row. */
export function repeatPattern(p: Pattern, times: number): Pattern {
  if (times === 1) return p;
  const { bars, endTick } = info(p);
  if (!Number.isInteger(times)) throw new RangeError(`a pattern of ${bars} bars doesn't fit a whole number of times in ${bars * times}`);
  const evs = events(p).filter((e) => e.tick < endTick);
  return rebuild(p, Array.from({ length: times }, (_, k) => evs.map((e) => ({ ...e, tick: e.tick + k * endTick }))).flat(), bars * times);
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

export { TYPE_CC };
