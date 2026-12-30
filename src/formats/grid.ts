import { GRID_KEY } from "./compose";
import { padLabel } from "./pads";
import { info, notes, PPQ, type Pattern } from "./pattern";

const letter = (velocity: number) => (velocity === 127 ? "X" : velocity === 110 ? "x" : velocity === 70 ? "o" : String(Math.max(1, Math.min(9, Math.round(velocity / 14)))));

/**
 * Render a pattern as a 16th-note step grid, one row per pad. Stable text, so `git diff`
 * on snapshots reads like a drum-machine diff. With `exact` it uses all the letters compose.ts reads:
 * velocities to within 7, and held notes.
 */
export function renderGrid(p: Pattern, padNames: Record<number, string> = {}, { exact = false } = {}): string {
  const { bars, beatsPerBar, endTick } = info(p);
  const step = PPQ / 4;
  const steps = Math.round(endTick / step);
  const ns = notes(p);
  const pads = [...new Set(ns.map((n) => n.pad))].sort((a, b) => a - b);
  const lines = [`# ${bars} bar(s) of ${beatsPerBar}/4, ${ns.length} note(s); ${exact ? GRID_KEY : "x = hit (velocity >= 100), o = softer, . = rest"}`];
  for (const pad of pads) {
    const row = new Array<string>(steps).fill(".");
    const offgrid: number[] = [];
    for (const n of ns.filter((n) => n.pad === pad)) {
      const s = Math.round(n.tick / step);
      if (s >= steps) continue;
      if (n.tick % step !== 0) offgrid.push(n.tick);
      row[s] = exact ? letter(n.velocity) : n.velocity >= 100 ? "x" : "o";
      if (exact) for (let k = s + 1; k < Math.min(steps, s + Math.round(n.gate / step)); k++) row[k] = "-";
    }
    const cells: string[] = [];
    for (let s = 0; s < steps; s += 4) cells.push(row.slice(s, s + 4).join(""));
    // A | would read as the start of the steps.
    const name = padNames[pad]?.trim().replaceAll("|", "/");
    const label = `${padLabel(pad).padEnd(3)} ${(name || "").slice(0, 12).padEnd(12)}`;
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
