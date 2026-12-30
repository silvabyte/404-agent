/** Note names, MIDI notes (60 = middle C, C4) and frequencies. */

const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const LETTERS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** "Eb2" as a MIDI note (C4 = 60), or null. */
export function noteNumber(name: string): number | null {
  const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(name.trim());
  return m ? LETTERS[m[1]!.toUpperCase()]! + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + (Number(m[3]) + 1) * 12 : null;
}
export const noteName = (midi: number) => { const n = Math.round(midi); return `${NOTES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`; };
export const noteHz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
export const hzNote = (f: number) => 69 + 12 * Math.log2(f / 440);
