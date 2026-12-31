/**
 * Writing patterns as text, in the shape renderGrid prints:
 *
 *   A1 |x... x... x... x...| x4
 *   A2 |.... X... .... x..o|
 *
 *   B1 @Eb2 |x--. .... x--. ....|
 *
 * and putting a pattern together from that: what's shorter loops to fill the pattern, and a pattern can start from
 * another one, with only some pads or bars replaced.
 */
import { padLabel, parsePadLabel } from "./pads";
import { buildPattern, editPattern, info, notes, PITCH_RANGE, repeatPattern, type Pattern } from "./pattern";
import { noteName, noteNumber } from "./notes";
import { STEP, stepNote, withPitches, type StepNote } from "./steps";

/** What the letters in a grid mean. The digits 1-9 are velocities 14-126. */
export const GRID_LETTERS = "x = hit (velocity 110), X = accent (127), o = soft (70), 1-9 = velocity from 14 to 126, - = hold the note before it, . = rest";

/** The same, as short as it goes. */
export const GRID_KEY = "X x o = velocity 127 110 70, 1-9 = 14-126, - = held, . = rest";

/** How pitches are written after a pad. */
export const GRID_PITCHES = 'A pad can have a row for each pitch, written after it: "B1 @+3 |x--. .... x--. ....|" is 3 semitones up (-12 to 12), and "B1 @Eb2 |...|" is a note, for a pad with an instrument that plays notes';

/** The MIDI notes pads play when they aren't pitched, by pad index, for the pads that have one. */
export type Roots = ReadonlyMap<number, number>;
const NO_ROOTS: Roots = new Map();
/** Whether anything in here is written as a note, so needs to know what the pads play. */
export const namesNotes = (grid: string) => /^\s*[A-Ja-j]\s*-?\s*\d{1,2}\s*@\s*[A-Ga-g]/m.test(grid);

/** "+3" or "Eb2" as semitones from what the pad plays. */
export function semitonesFor(pad: number, asked: string, roots: Roots): number {
  const at = `${padLabel(pad)} @${asked}`, root = roots.get(pad), note = noteNumber(asked);
  if (/^[+-]?\d{1,2}$/.test(asked)) {
    if (Math.abs(Number(asked)) > PITCH_RANGE) throw new Error(`${at}: a pitch is -${PITCH_RANGE} to +${PITCH_RANGE} semitones`);
    return Number(asked);
  }
  if (note === null) throw new Error(`${at}: write a pitch as semitones, like @+3 or @-5, or as a note, like @Eb2`);
  if (root === undefined) throw new Error(`${at}: only pads with a DOOM OS instrument that plays notes can take note names. Give semitones from the pad's own pitch, like @+3`);
  const away = note - Math.round(root);
  if (Math.abs(away) > PITCH_RANGE) throw new Error(`${at} is ${Math.abs(away)} semitones ${away > 0 ? "above" : "below"} ${noteName(root)}, which the pad plays. A pattern reaches ${PITCH_RANGE} either way. Change the instrument's octave or tune, or put the same instrument on another pad`);
  return away;
}

interface Row { pad: number; pitch?: number; steps: number; notes: StepNote[] }
export interface Grid { bars: number; beatsPerBar: number; rows: Row[] }

const velocityOf = (c: string) => (c === "x" ? 110 : c === "X" ? 127 : c === "o" ? 70 : /[1-9]/.test(c) ? Number(c) * 14 : null);

export function parseGrid(text: string, roots: Roots = NO_ROOTS): Grid {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("```"));
  // The first line of a printed grid says "2 bar(s) of 3/4".
  const beatsPerBar = Number(/^#.*\bof (\d)\/4\b/m.exec(lines.join("\n"))?.[1] ?? 4);
  const perBar = beatsPerBar * 4;
  const rows = lines.filter((l) => !l.startsWith("#")).map((line): Row => {
    const m = /^([A-Ja-j]\s*-?\s*\d{1,2})\b(?:\s*@\s*([^\s|]+))?[^|]*\|(.*)\|\s*(?:x\s*(\d+))?\s*(?:\(\d+ off-grid\))?$/.exec(line);
    if (!m) throw new Error(`can't read the grid line "${line}". Write a pad, then its steps between bars, like: A1 |x... x... x... x...| x4`);
    const pad = parsePadLabel(m[1]!), label = padLabel(pad), times = Number(m[4] ?? 1), pitch = m[2] === undefined ? undefined : semitonesFor(pad, m[2], roots);
    if (times < 1 || times > 64) throw new Error(`${label}: x${times} should be x1 to x64`);
    const cells = m[3]!.split("|").map((bar, i) => {
      const steps = bar.replace(/\s/g, "");
      if (!steps || steps.length % perBar) throw new Error(`${label}: ${m[3]!.includes("|") ? `part ${i + 1}` : "the row"} has ${steps.length} steps. A bar is ${perBar}: ${"x... ".repeat(beatsPerBar).trim()}`);
      return steps;
    }).join("");
    const found: StepNote[] = [];
    [...cells].forEach((c, step) => {
      const velocity = velocityOf(c), last = found.at(-1);
      if (velocity !== null) found.push({ step, pad: label, velocity, lengthSteps: 1, ...(pitch === undefined ? {} : { pitch }) });
      else if (c === "-") {
        if (!last || last.step + last.lengthSteps! !== step) throw new Error(`${label}: the - at step ${step} has no note before it to hold`);
        last.lengthSteps!++;
      } else if (c !== ".") throw new Error(`${label}: "${c}" isn't a step. ${GRID_LETTERS}`);
    });
    return loopRow({ pad, pitch, steps: cells.length, notes: found }, cells.length * times);
  });
  if (!rows.length) throw new Error("the grid has no rows. Write one per pad, like: A1 |x... x... x... x...|");
  const twice = rows.find((r, i) => rows.findIndex((o) => o.pad === r.pad && (o.pitch ?? 0) === (r.pitch ?? 0)) !== i);
  if (twice) throw new Error(`the grid has two rows for ${padLabel(twice.pad)}${twice.pitch ? " at one pitch" : ""}. Put them in one`);
  return { rows, beatsPerBar, bars: Math.max(...rows.map((r) => r.steps)) / perBar };
}

function loopRow(r: Row, steps: number): Row {
  if (steps % r.steps) throw new Error(`${padLabel(r.pad)} is ${r.steps} steps long, which doesn't fit a whole number of times in ${steps}`);
  return { ...r, steps, notes: Array.from({ length: steps / r.steps }, (_, k) => r.notes.map((n) => ({ ...n, step: n.step + k * r.steps }))).flat() };
}

export interface Composition {
  grid?: string;
  notes?: StepNote[];
  /** Length. Default: the grid's, or the pattern's it starts from. */
  bars?: number;
  /** Then play all of it this many times over. */
  repeat?: number;
  /** Start from this pattern. The pads in the grid or notes are replaced, everything else in it stays as it is. */
  from?: Pattern;
  /** With `from`: put the grid at this bar (from 1) and leave the pads' other bars alone. */
  atBar?: number;
  /** What pads play, for pitches given as notes. */
  roots?: Roots;
}

/** Bad pad labels and steps past the end, in notes, are dropped and counted. */
export function compose(c: Composition): { pattern: Pattern; dropped: number } {
  if (c.grid !== undefined && c.notes) throw new Error("give a grid or notes, not both");
  const grid = c.grid === undefined ? null : parseGrid(c.grid, c.roots);
  if (!grid && !c.notes && !c.from) throw new Error("give a grid, or notes and bars");
  if (c.atBar !== undefined && !(grid && c.from)) throw new Error("atBar needs a grid and startFrom");
  const base = c.from && info(c.from);
  if (base && grid && grid.beatsPerBar !== base.beatsPerBar) throw new Error(`the pattern is in ${base.beatsPerBar}/4 and the grid in ${grid.beatsPerBar}/4. Start the grid with "# of ${base.beatsPerBar}/4"`);
  const bars = c.bars ?? Math.max(base?.bars ?? 0, c.atBar === undefined ? grid?.bars ?? 0 : 0);
  if (!bars) throw new Error("bars is required with notes");
  const repeat = c.repeat ?? 1;
  if (bars * repeat > 64) throw new Error(`${bars} bars ${repeat} times is ${bars * repeat}. A pattern has at most 64`);
  const beatsPerBar = base?.beatsPerBar ?? grid?.beatsPerBar ?? 4, perBar = beatsPerBar * 4;
  if (grid && c.atBar === undefined && grid.bars > bars) throw new Error(`the grid is ${grid.bars} bars long, more than ${bars}`);

  let dropped = 0;
  const first = c.atBar === undefined ? 0 : (c.atBar - 1) * perBar;
  const length = c.atBar === undefined ? bars * perBar : grid!.bars * perBar;
  if (first + length > bars * perBar) throw new Error(`bars ${c.atBar}-${c.atBar! + grid!.bars - 1} run past the pattern's ${bars}`);
  const written = grid
    ? grid.rows.flatMap((r) => loopRow(r, length).notes.map((n) => ({ ...n, step: n.step + first })))
    : (c.notes ?? []);
  const added = withPitches(written.flatMap((n) => {
    const note = stepNote(n, bars * perBar);
    if (!note) dropped++;
    return note ?? [];
  }));
  if (!c.from) return { pattern: repeatPattern(buildPattern(added, bars, beatsPerBar), repeat), dropped };

  const filled = bars > base!.bars ? repeatPattern(c.from, bars / base!.bars) : c.from;
  const pads = new Set(grid ? grid.rows.map((r) => r.pad) : added.map((n) => n.pad));
  // A note played a little early counts as the step it's drawn on.
  const tick = (step: number) => (step === 0 ? 0 : step === bars * perBar ? Infinity : (step - 0.5) * STEP);
  return { pattern: repeatPattern(editPattern(filled, { bars, pads, from: tick(first), to: tick(first + length), add: added }), repeat), dropped };
}

/** The pads a pattern plays. */
export const padsIn = (p: Pattern) => new Set(notes(p).map((n) => n.pad));
