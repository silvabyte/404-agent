import { GRID_KEY } from "./compose";
import { noteName } from "./notes";
import { padLabel } from "./pads";
import { info, notes, PPQ, semitonesOf, type Pattern } from "./pattern";

const letter = (velocity: number) => (velocity === 127 ? "X" : velocity === 110 ? "x" : velocity === 70 ? "o" : String(Math.max(1, Math.min(9, Math.round(velocity / 14)))));

/**
 * Render a pattern as a 16th-note step grid, one row per pad, or per pitch for a pad that plays several. Stable text, so
 * `git diff` on snapshots reads like a drum-machine diff. With `exact` it uses all the letters compose.ts reads:
 * velocities to within 7, and held notes. `roots` are the notes pads play unpitched, where that's known: pitches are then
 * shown as notes.
 */
export function renderGrid(p: Pattern, padNames: Record<number, string> = {}, { exact = false, roots = new Map() }: { exact?: boolean; roots?: ReadonlyMap<number, number> } = {}): string {
  const { bars, beatsPerBar, endTick } = info(p);
  const step = PPQ / 4;
  const steps = Math.round(endTick / step);
  const ns = notes(p).map((n) => ({ ...n, semitones: semitonesOf(n.pitch) }));
  const rows = [...new Map(ns.map((n) => [`${n.pad} ${n.semitones}`, { pad: n.pad, semitones: n.semitones }])).values()].sort((a, b) => a.pad - b.pad || (b.semitones ?? 0) - (a.semitones ?? 0));
  const pitched = rows.some((r) => r.semitones !== null);
  const key = exact ? `${GRID_KEY}${pitched ? ", @ = pitch" : ""}` : `x = hit (velocity >= 100), o = softer, ${pitched ? "- = held, @ = pitch, " : ""}. = rest`;
  const lines = [`# ${bars} bar(s) of ${beatsPerBar}/4, ${ns.length} note(s); ${key}`];
  for (const { pad, semitones } of rows) {
    const row = new Array<string>(steps).fill(".");
    const offgrid: number[] = [];
    for (const n of ns.filter((n) => n.pad === pad && n.semitones === semitones)) {
      const s = Math.round(n.tick / step);
      if (s >= steps) continue;
      if (n.tick % step !== 0) offgrid.push(n.tick);
      row[s] = exact ? letter(n.velocity) : n.velocity >= 100 ? "x" : "o";
      // How long a note is held matters for a melody. For drums it's clutter, unless every detail counts.
      if (exact || semitones !== null) for (let k = s + 1; k < Math.min(steps, s + Math.round(n.gate / step)) && row[k] === "."; k++) row[k] = "-";
    }
    const cells: string[] = [];
    for (let s = 0; s < steps; s += 4) cells.push(row.slice(s, s + 4).join(""));
    // A | would read as the start of the steps, and an @ as a pitch.
    const name = padNames[pad]?.trim().replaceAll("|", "/").replace(/^@+/, "");
    const root = roots.get(pad);
    const pitch = semitones === null ? "" : `@${root === undefined ? `${semitones >= 0 ? "+" : ""}${semitones}` : noteName(root + semitones)}`.padEnd(5);
    const label = `${padLabel(pad).padEnd(3)} ${pitch}${(name || "").slice(0, 12).padEnd(12)}`;
    const bar = beatsPerBar;
    const grouped: string[] = [];
    for (let b = 0; b < cells.length; b += bar) grouped.push(cells.slice(b, b + bar).join(" "));
    lines.push(`${label} |${grouped.join(" | ")}|${offgrid.length ? `  (${offgrid.length} off-grid)` : ""}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * A drawn grid in fewer letters: a row whose bars repeat is drawn once, with x4 after it, which compose.ts reads as the
 * same steps. `last` leaves out all but the last bars.
 */
export function foldGrid(grid: string, last = Infinity): string {
  let cut = 0;
  const lines = grid.trimEnd().split("\n").map((line) => {
    const m = /^([^#|][^|]*\|)(.*)\|(.*)$/.exec(line);
    if (!m) return line;
    const all = m[2]!.split(" | "), bars = all.slice(-last);
    cut = Math.max(cut, all.length - bars.length);
    let period = 1;
    while (bars.length % period || bars.some((b, i) => b !== bars[i % period])) period++;
    return `${m[1]}${bars.slice(0, period).join(" | ")}|${period < bars.length ? ` x${bars.length / period}` : ""}${m[3]}`;
  });
  return `${lines.join("\n")}\n${cut ? `(${cut} earlier bars left out)\n` : ""}`;
}
