/** Export a pattern as a format-0 Standard MIDI File (division 480), using mode A pad notes. */
import { padToNote } from "../midi/map";
import { info, notes, PPQ, type Pattern } from "./pattern";

function vlq(n: number): number[] {
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
}

export function patternToSmf(p: Pattern, bpm: number): Uint8Array {
  const { endTick, beatsPerBar } = info(p);
  type Ev = { t: number; order: number; bytes: number[] };
  const evs: Ev[] = [];
  const usPerQ = Math.trunc(60_000_000 / bpm);
  evs.push({ t: 0, order: 0, bytes: [0xff, 0x51, 0x03, (usPerQ >> 16) & 0xff, (usPerQ >> 8) & 0xff, usPerQ & 0xff] });
  evs.push({ t: 0, order: 1, bytes: [0xff, 0x58, 0x04, beatsPerBar, 2, 24, 8] });
  for (const n of notes(p)) {
    const [ch, note] = padToNote(n.pad);
    evs.push({ t: n.tick, order: 3, bytes: [0x90 | (ch - 1), note, n.velocity] });
    evs.push({ t: Math.min(n.tick + n.gate, endTick), order: 2, bytes: [0x80 | (ch - 1), note, n.offVelocity] });
  }
  evs.sort((a, b) => a.t - b.t || a.order - b.order);
  const track: number[] = [];
  let last = 0;
  for (const e of evs) {
    track.push(...vlq(e.t - last), ...e.bytes);
    last = e.t;
  }
  track.push(...vlq(Math.max(0, endTick - last)), 0xff, 0x2f, 0x00);
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (PPQ >> 8) & 0xff, PPQ & 0xff];
  const len = track.length;
  return Uint8Array.from([...header, 0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff, ...track]);
}
