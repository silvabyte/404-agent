/** Save, back up and write patterns and chains. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { attempt } from "../../errors";
import { stepsToPattern } from "../../formats/steps";
import { snapshotProject } from "../../projects/snapshot";
import { drawPattern } from "../playing";
import { Bars, CHANGES, padIndex, PadLabel, Project, READS, StepNote } from "../schemas";
import { ok, type Kit } from "../tool";

export function patternTools(kit: Kit) {
  const { session, computer, tool } = kit;
  const { changed } = kit.audio;

  tool("save_pattern", {
    title: "Save a pattern locally",
    description: "Save step notes on the computer as .BIN and .mid. Writes nothing to the unit.",
    inputSchema: z.object({ notes: z.array(StepNote), bars: Bars, name: z.string().min(1).max(64), bpm: z.number().min(30).max(300).optional() }),
    annotations: READS,
  }, function* ({ notes: ns, bars, name, bpm }) {
    const { pattern, dropped } = yield* attempt(() => stepsToPattern(ns, bars));
    return ok({ files: yield* session.savePattern(pattern, bpm ?? session.project?.tempo ?? 90, name), droppedNotes: dropped }, drawPattern(session, pattern));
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
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }),
    annotations: READS,
  }, function* ({ limit }) {
    const store = computer.storeDir();
    if (!existsSync(join(store, ".git"))) return ok("no snapshots yet");
    const r = spawnSync("git", ["-C", store, "log", `-${limit ?? 20}`, "--stat", "--format=%h %ad %s", "--date=iso"], { encoding: "utf8" });
    return ok(r.stdout || r.stderr);
  });

  tool("write_pattern", {
    title: "Write a pattern to the unit",
    description: "Write step notes into a pattern slot, replacing it. Undoable.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot A1..J16"), notes: z.array(StepNote), bars: Bars, project: Project }),
    annotations: CHANGES,
  }, function* ({ slot, notes: ns, bars, project }) {
    yield* session.ensure();
    const { pattern, dropped } = yield* attempt(() => stepsToPattern(ns, bars));
    const proj = yield* kit.project(project);
    const r = yield* session.writePattern(proj, yield* padIndex(slot), pattern);
    return ok({ wrote: r.path, project: proj, slot: slot.toUpperCase(), droppedNotes: dropped, ...changed(r.change), ...(r.notes.length ? { notes: r.notes } : {}) }, drawPattern(session, pattern));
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
