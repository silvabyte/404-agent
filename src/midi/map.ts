/**
 * SP-404MKII pad <-> MIDI note mapping (Roland SP-404MK2 Reference Manual v5 MIDI chart,
 * as summarised in 404Lab knowledge/notes/midi.md).
 *
 * Mode A (default): channel 1-10 = bank A-J; notes 36-51, pad 13 = 36, pad 1 = 48.
 * Mode B: channel pair (first = banks A-E, second = F-J), notes 12-91, A13 = 12, A1 = 24.
 * Channel 16 notes 36-60 play the selected pad chromatically.
 */
export type MidiMode = "A" | "B";

export interface MidiMapOptions {
  mode: MidiMode;
  /** Mode B: first channel of the pair, 1-based (setting "Pad MIDI Channels"). */
  pairChannel?: number;
  /** Mode B: the unit's "Note offset" setting. Unverified how it applies; added to notes. */
  noteOffset?: number;
}

export const DEFAULT_MAP: MidiMapOptions = { mode: "A" };

/** Position of a pad (0-15) in the 4x4 grid counted from the bottom-left, as notes rise. */
function gridOffset(pad0: number): number {
  const row = Math.floor(pad0 / 4); // 0 = top row (pads 1-4)
  const col = pad0 % 4;
  return (3 - row) * 4 + col;
}

function padFromOffset(off: number): number {
  const rowFromBottom = Math.floor(off / 4);
  return (3 - rowFromBottom) * 4 + (off % 4);
}

export type PadEvent = { kind: "pad"; pad: number } | { kind: "chromatic"; semitone: number } | { kind: "ext-source" };

/** channel is 1-based. Returns undefined for notes that are not pads. */
export function noteToPad(channel: number, note: number, o: MidiMapOptions = DEFAULT_MAP): PadEvent | undefined {
  if (channel === 16 && note >= 36 && note <= 60) return { kind: "chromatic", semitone: note - 48 };
  if (o.mode === "A") {
    if (channel < 1 || channel > 10) return undefined;
    if (note === 35) return { kind: "ext-source" };
    if (note < 36 || note > 51) return undefined;
    return { kind: "pad", pad: (channel - 1) * 16 + padFromOffset(note - 36) };
  }
  const first = o.pairChannel ?? 1;
  const group = channel === first ? 0 : channel === first + 1 ? 1 : -1;
  if (group < 0) return undefined;
  const n = note - (o.noteOffset ?? 0);
  if (n === 0) return { kind: "ext-source" };
  if (n < 12 || n > 91) return undefined;
  const bankInGroup = Math.floor((n - 12) / 16);
  return { kind: "pad", pad: (group * 5 + bankInGroup) * 16 + padFromOffset((n - 12) % 16) };
}

/** The note that holds the unit's EXT SOURCE button down: [channel (1-based), note]. */
export const extSourceNote = (o: MidiMapOptions = DEFAULT_MAP): [number, number] => (o.mode === "A" ? [1, 35] : [o.pairChannel ?? 1, o.noteOffset ?? 0]);

/** Returns [channel (1-based), note]. */
export function padToNote(pad: number, o: MidiMapOptions = DEFAULT_MAP): [number, number] {
  const bank = Math.floor(pad / 16);
  const off = gridOffset(pad % 16);
  if (o.mode === "A") return [bank + 1, 36 + off];
  const group = bank >= 5 ? 1 : 0;
  return [(o.pairChannel ?? 1) + group, 12 + (bank - group * 5) * 16 + off + (o.noteOffset ?? 0)];
}
