import { noteName } from "./notes";
import { padLabel } from "./pads";
import { info, notes, PPQ, semitonesOf, type Pattern } from "./pattern";

/**
 * Render a pattern as a 16th-note step grid, one row per pad, or per pitch for a pad that plays several. Stable text, so
 * `git diff` on snapshots reads like a drum-machine diff. `roots` are the notes pads play unpitched, where that's known:
 * pitches are then shown as notes.
 */
export function renderGrid(p: Pattern, padNames: Record<number, string> = {}, roots: ReadonlyMap<number, number> = new Map()): string {
  const { bars, beatsPerBar, endTick } = info(p);
  const step = PPQ / 4;
  const steps = Math.round(endTick / step);
  const ns = notes(p).map((n) => ({ ...n, semitones: semitonesOf(n.pitch) }));
  const rows = [...new Map(ns.map((n) => [`${n.pad} ${n.semitones}`, { pad: n.pad, semitones: n.semitones }])).values()].sort((a, b) => a.pad - b.pad || (b.semitones ?? 0) - (a.semitones ?? 0));
  const lines = [`# ${bars} bar(s) of ${beatsPerBar}/4, ${ns.length} note(s); x = hit (velocity >= 100), o = softer, ${rows.some((r) => r.semitones !== null) ? "- = held, @ = pitch, " : ""}. = rest`];
  for (const { pad, semitones } of rows) {
    const row = new Array<string>(steps).fill(".");
    const offgrid: number[] = [];
    for (const n of ns.filter((n) => n.pad === pad && n.semitones === semitones)) {
      const s = Math.round(n.tick / step);
      if (s >= steps) continue;
      if (n.tick % step !== 0) offgrid.push(n.tick);
      row[s] = n.velocity >= 100 ? "x" : "o";
      // How long a note is held matters for a melody. For drums it's clutter.
      if (semitones !== null) for (let k = 1; k < Math.round(n.gate / step) && s + k < steps && row[s + k] === "."; k++) row[s + k] = "-";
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
