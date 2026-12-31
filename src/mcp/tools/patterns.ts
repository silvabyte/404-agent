/** Save, back up and write patterns and chains. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { attempt } from "../../errors";
import { compose, padsIn } from "../../formats/compose";
import { padLabel } from "../../formats/pads";
import { info, notes as notesIn, type Pattern } from "../../formats/pattern";
import { snapshotProject } from "../../projects/snapshot";
import { parsePattern } from "../../formats/pattern";
import { drawPattern, namesIn, readPattern, rootsFor } from "../playing";
import { Bars, CHANGES, Grid, padIndex, PadLabel, PLAYS, Project, READS, StepNote } from "../schemas";
import { fail, ok, type Kit } from "../tool";

/**
 * Slots and pads have the same labels, so an agent that put a kit on bank C and its patterns in B1-B8 told the person it
 * was all "on bank C". When the two banks differ, the answer says which is which.
 */
function otherBank(slot: string, p: Pattern): { banks?: string } {
  const at = slot.trim()[0]!.toUpperCase(), sounds = [...new Set([...padsIn(p)].sort((a, b) => a - b).map((pad) => padLabel(pad)[0]!))];
  return !sounds.length || sounds.includes(at) ? {} : { banks: `The pattern is in pattern bank ${at}, its sounds are on pad bank ${sounds.join(" and ")}. Tell the person both` };
}

export function patternTools(kit: Kit) {
  const { session, computer, tool } = kit;
  const { changed } = kit.audio;

  tool("save_pattern", {
    title: "Save a pattern locally",
    description: "Save a grid or step notes on the computer as .BIN and .mid. Writes nothing to the unit.",
    inputSchema: z.object({ grid: Grid, notes: z.array(StepNote).optional().describe("Or: a list of notes"), bars: Bars.optional().describe("Required with notes"), name: z.string().min(1).max(64), bpm: z.number().min(30).max(300).optional() }),
    annotations: READS,
  }, function* ({ grid, notes, bars, name, bpm }) {
    const roots = yield* rootsFor(session, grid);
    const { pattern, dropped } = yield* attempt(() => compose({ grid, notes, bars, roots }));
    const tempo = bpm ?? (yield* Effect.orElseSucceed(session.view.tempoNow(), () => null))?.bpm ?? 90;
    return ok({ files: yield* session.savePattern(pattern, tempo, name), droppedNotes: dropped }, ...(notes ? [yield* drawPattern(session, pattern)] : []));
  });

  tool("snapshot", {
    title: "Back up a project (git)",
    description: "Back up a whole project to the computer (a git repo). Changes are already undoable without this.",
    inputSchema: z.object({ project: Project, withSamples: z.boolean().optional().describe("Also pull .SMP audio (slow)"), message: z.string().max(200).optional() }),
    annotations: READS,
  }, function* ({ project, withSamples, message }) {
    yield* session.ensure();
    const r = yield* snapshotProject(yield* session.requireClient(), yield* kit.project(project), computer.storeDir(), { withSamples, message });
    return ok({ dir: r.dir, files: r.files, commit: r.commit ?? "(no changes since last snapshot)", nonStockData: r.unknown });
  });

  tool("history", {
    title: "Snapshot history",
    description: "List project backups.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional().describe("Default 10") }),
    annotations: READS,
  }, function* ({ limit }) {
    const store = computer.storeDir();
    if (!existsSync(join(store, ".git"))) return ok("no snapshots yet");
    const r = spawnSync("git", ["-C", store, "log", `-${limit ?? 10}`, "--shortstat", "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M"], { encoding: "utf8" });
    return ok(r.stdout || r.stderr);
  });

  tool("write_pattern", {
    title: "Write a pattern to the unit",
    description:
      "Write a pattern slot, replacing it, from a grid (the easiest way), step notes, or a .BIN file from capture_playing. " +
      "To change a pattern, set startFrom and give only the rows to replace: the other pads keep their exact timing and velocity. A row of rests clears a pad. " +
      "Basslines, melodies and chords: give a pad a row per pitch, like B1 @Eb2 |x--. .... x--. ....| (instruments) or B1 @+3 |...| (any pad). Undoable.",
    inputSchema: z.object({
      slot: PadLabel.describe("Pattern slot A1..J16. Not a pad: slot C1 is in pattern bank C, wherever its sounds are"),
      grid: Grid,
      notes: z.array(StepNote).optional().describe("Or: a list of notes"),
      bars: Bars.optional().describe("Length in bars. Required with notes; otherwise the grid's length, or startFrom's"),
      repeat: z.number().int().min(1).max(64).optional().describe("Write all of it this many times in a row"),
      file: z.string().optional().describe("Or: a local .BIN pattern file, written exactly as it is"),
      startFrom: PadLabel.optional().describe("Pattern slot to start from, often the same as slot. Alone, it copies that pattern"),
      atBar: z.number().int().min(1).max(64).optional().describe("With startFrom: put the grid at this bar and keep the pads' other bars, e.g. 4 for a fill in the last of 4"),
      project: Project,
    }),
    annotations: CHANGES,
  }, function* ({ slot, project, startFrom, file, ...what }) {
    if (file && (startFrom || what.grid !== undefined || what.notes)) return fail("file is a whole pattern: leave out grid, notes and startFrom");
    yield* session.ensure();
    const proj = yield* kit.project(project);
    const path = file && (yield* computer.files.read(file));
    const from = path ? yield* attempt(() => parsePattern(readFileSync(path))) : startFrom === undefined ? undefined : yield* readPattern(yield* session.requireClient(), proj, startFrom);
    const roots = yield* rootsFor(session, what.grid, proj);
    const { pattern, dropped } = yield* attempt(() => compose({ ...what, from, roots }));
    const r = yield* session.writePattern(proj, yield* padIndex(slot), pattern);
    // A grid that was written as given needn't be read back: only whose pads they are.
    const asGiven = what.grid !== undefined && startFrom === undefined;
    return ok({
      wrote: r.path, project: proj, slot: slot.toUpperCase(), bars: info(pattern).bars, noteCount: notesIn(pattern).length, ...(dropped ? { droppedNotes: dropped } : {}), ...changed(r.change),
      ...(asGiven ? { pads: yield* namesIn(session, pattern, proj) } : {}),
      ...otherBank(slot, pattern),
      next: `Offer to play it: play_pattern with slot ${slot.toUpperCase()}${project ? ` and project ${proj}` : ""}`,
      ...(r.notes.length ? { notes: r.notes } : {}),
    }, ...(asGiven ? [] : [yield* drawPattern(session, pattern, proj)]));
  });

  tool("confirm_doom_os", {
    title: "Remember if patterns work in DOOM OS",
    description: "Record what the person said when asked if a pattern written with write_pattern plays right in DOOM OS. It's remembered, so they aren't asked again.",
    inputSchema: z.object({ patternsWork: z.boolean() }),
    annotations: PLAYS,
  }, function* ({ patternsWork }) {
    yield* session.confirmDoomOs(patternsWork);
    return ok({ remembered: patternsWork ? "Patterns written from here work in DOOM OS. No need to ask again." : "Patterns written from here don't come out right in DOOM OS." });
  });

  tool("delete_pattern", {
    title: "Delete a pattern",
    description: "Delete a pattern. Undoable.",
    inputSchema: z.object({ slot: PadLabel, project: Project }),
    annotations: CHANGES,
  }, function* ({ slot, project }) {
    const proj = yield* kit.project(project);
    const r = yield* session.deletePattern(proj, yield* padIndex(slot));
    return ok({ deleted: r.path, ...changed(r.change) });
  });

  tool("write_chain", {
    title: "Write a pattern chain",
    description: "Write one of a project's 16 pattern chains: pattern slots in order and a repeat mode. Undoable.",
    inputSchema: z.object({
      chain: z.number().int().min(1).max(16).describe("Chain 1-16"),
      patterns: z.array(PadLabel).max(160).describe("Pattern slots in play order"),
      repeat: z.string().max(16).optional().describe('Repeat mode as the unit names it, e.g. "All" or "Off" (default "All")'),
      project: Project,
    }),
    annotations: CHANGES,
  }, function* ({ chain, patterns, repeat, project }) {
    const proj = yield* kit.project(project);
    const r = yield* session.writeChain(proj, chain - 1, { repeat: repeat ?? "All", current: 0, patterns: yield* Effect.forEach(patterns, (p) => padIndex(p)) });
    return ok({ wrote: r.path, ...changed(r.change) });
  });
}
