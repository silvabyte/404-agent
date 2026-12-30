/** Patterns and takes, as the tools read and show them. */
import { readFileSync } from "node:fs";
import type { ServerContext } from "@modelcontextprotocol/server";
import { Effect } from "effect";
import type { z } from "zod";
import type { Sp404Client } from "../device/client";
import { rootNote } from "../doomos/instruments";
import { attempt, problem, type UnitError } from "../errors";
import { foldGrid, renderGrid } from "../formats/grid";
import { padLabel, patternFileName, projectDir } from "../formats/pads";
import { notes as notesIn, parsePattern, type Pattern } from "../formats/pattern";
import { compose, namesNotes, padsIn, type Roots } from "../formats/compose";
import { patternToSteps } from "../formats/steps";
import type { LiveSession } from "../live/session";
import { padIndex, type StepNote } from "./schemas";
import { waitAWhile, type Kit } from "./tool";

/** A pattern as a step grid, with the pads' names in its project (default: the one the unit is in). */
export const drawPattern = (session: LiveSession, p: Pattern, project?: number) => Effect.gen(function* () {
  const names = yield* session.view.padNames(padsIn(p), project);
  const roots = hasPitches(p) ? yield* Effect.orElseSucceed(padRoots(session, project), () => new Map<number, number>()) : undefined;
  return foldGrid(renderGrid(p, names, { exact: true, roots }));
});
export const hasPitches = (p: Pattern) => notesIn(p).some((n) => n.pitch !== 0);

/** The notes that pads with an instrument play unpitched. */
const padRoots = (session: LiveSession, project?: number): Effect.Effect<Roots, UnitError> => Effect.gen(function* () {
  const on = yield* session.instrumentsOn(project ?? (yield* session.currentProject()));
  return new Map([...on].flatMap(([pad, i]) => { const root = rootNote(i.type, i.settings); return root === null ? [] : [[pad, root] as const]; }));
});
/** The same, if the grid has note names to look up with them. */
export const rootsFor = (session: LiveSession, grid: string | undefined, project?: number) => (grid && namesNotes(grid) ? padRoots(session, project) : Effect.succeed(undefined));

/** The pads a pattern plays, by name: {A1: "KICK"}. */
export const namesIn = (session: LiveSession, p: Pattern, project?: number) => Effect.map(session.view.padNames(padsIn(p), project), (names) => Object.fromEntries([...padsIn(p)].sort((a, b) => a - b).map((pad) => [padLabel(pad), names[pad] ?? ""])));

/** A pattern as step notes, as the tools take them: a length of 1 is left out. For when a grid isn't exact enough. */
export const listNotes = (p: Pattern) => patternToSteps(p).notes.map(({ lengthSteps, ...n }) => (lengthSteps === 1 ? n : { ...n, lengthSteps }));

export const readPattern = Effect.fnUntraced(function* (client: Sp404Client, project: number, slot: string): Effect.fn.Return<Pattern, UnitError> {
  const index = yield* padIndex(slot);
  const path = `${projectDir(project)}/PTN/${patternFileName(index)}`;
  if (!(yield* client.stat(path))) return yield* problem(`project ${project} has no pattern ${slot.toUpperCase()}`);
  const bytes = yield* client.readFile(path);
  return yield* attempt(() => parsePattern(bytes));
});

/** A pattern from a grid, step notes, a slot on the unit, or a local .BIN file, and the project it's in. */
export const resolvePattern = Effect.fnUntraced(function* (kit: Kit, a: { grid?: string; notes?: z.infer<typeof StepNote>[]; bars?: number; slot?: string; project?: number; file?: string }): Effect.fn.Return<{ p: Pattern; what: string; dropped: number; project?: number }, UnitError> {
  const { notes, bars, file } = a;
  if (notes || a.grid !== undefined) {
    const roots = yield* rootsFor(kit.session, a.grid, a.project);
    const { pattern, dropped } = yield* attempt(() => compose({ grid: a.grid, notes, bars, roots }));
    return { p: pattern, what: notes ? `${notes.length} notes` : "a grid", dropped, project: a.project };
  }
  if (a.slot) {
    yield* kit.session.ensure();
    const project = yield* kit.project(a.project);
    return { p: yield* readPattern(yield* kit.session.requireClient(), project, a.slot), what: `pattern ${a.slot.toUpperCase()} of project ${project}`, dropped: 0, project };
  }
  if (file) {
    const path = yield* kit.computer.files.read(file);
    return { p: yield* attempt(() => parsePattern(readFileSync(path))), what: file, dropped: 0 };
  }
  return yield* problem("give a grid, notes+bars, slot, or file");
});

/**
 * Listen for a take; returns the window to measure, in seconds. While a click from play_pattern
 * is still going, wait for it to end instead and measure from its start: this call may come a
 * few seconds into the take.
 */
export const hear = Effect.fnUntraced(function* (session: LiveSession, listenSeconds: number | undefined, seconds: number | undefined, ctx: ServerContext): Effect.fn.Return<number> {
  const take = listenSeconds ? session.clickUnderWay() : null;
  if (!take) {
    if (listenSeconds) yield* waitAWhile(listenSeconds * 1000, ctx);
    return seconds ?? listenSeconds ?? 16;
  }
  yield* waitAWhile(Math.min(50000, take.toMs + 30000 / take.bpm - Date.now()), ctx, "listening to the take");
  return Math.min(600, Math.max(seconds ?? 2, (Date.now() - take.fromMs) / 1000));
});
