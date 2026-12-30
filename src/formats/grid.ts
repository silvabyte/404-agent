import { padLabel } from "./pads";
import { info, notes, PPQ, type Pattern } from "./pattern";

/**
 * Render a pattern as a 16th-note step grid, one row per pad. Stable text, so `git diff`
 * on snapshots reads like a drum-machine diff.
 */
export function renderGrid(p: Pattern, padNames: Record<number, string> = {}): string {
  const { bars, beatsPerBar, endTick } = info(p);
  const step = PPQ / 4;
  const steps = Math.round(endTick / step);
  const ns = notes(p);
  const pads = [...new Set(ns.map((n) => n.pad))].sort((a, b) => a - b);
  const lines = [`# ${bars} bar(s) of ${beatsPerBar}/4, ${ns.length} note(s); x = hit (velocity >= 100), o = softer, . = rest`];
  for (const pad of pads) {
    const row = new Array<string>(steps).fill(".");
    const offgrid: number[] = [];
    for (const n of ns.filter((n) => n.pad === pad)) {
      const s = Math.round(n.tick / step);
      if (s >= steps) continue;
      if (n.tick % step !== 0) offgrid.push(n.tick);
      row[s] = n.velocity >= 100 ? "x" : "o";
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
