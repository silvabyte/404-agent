/** Walk back and forth through the changes. */
import { z } from "zod";
import { clip } from "../brief";
import { CHANGES, READS } from "../schemas";
import { ok, type Kit } from "../tool";

export function undoTools(kit: Kit) {
  const { session, tool } = kit;
  const depths = () => { const { undoDepth, redoDepth } = session.history.stacks(0); return { undoDepth, redoDepth }; };

  tool("undo", {
    title: "Undo changes",
    description: "Undo the last change(s) made through this server. Hand edits made since are saved first.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional().describe("How many changes, default 1") }),
    annotations: CHANGES,
  }, function* ({ steps }) {
    kit.audio.forget();
    const r = yield* session.undo(steps ?? 1);
    if (!r.length) return ok("nothing to undo");
    return ok({ undone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...depths() });
  });

  tool("redo", {
    title: "Redo changes",
    description: "Redo undone change(s). A new change clears the redo stack.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional() }),
    annotations: CHANGES,
  }, function* ({ steps }) {
    kit.audio.forget();
    const r = yield* session.redo(steps ?? 1);
    if (!r.length) return ok("nothing to redo");
    return ok({ redone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...depths() });
  });

  tool("changes", {
    title: "Change history",
    description: "List changes you can undo and redo. Pass id to see what one change did.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional().describe("Default 10"), id: z.number().int().min(1).max(1e9).optional() }),
    annotations: READS,
  }, function* ({ limit, id }) {
    const { dir } = session.history;
    if (id) return ok(clip((yield* session.history.diff(id)) || "(no differences)", 4000, `All of it is in the git repo ${dir}`));
    const { undo, redo, ...depths } = session.history.stacks(limit ?? 10);
    const brief = (es: typeof undo) => es.map((e) => ({ id: e.id, label: e.label, at: e.at.slice(0, 16) }));
    return ok({ undo: brief(undo), redo: brief(redo), ...depths, repo: dir }, session.history.log(limit ?? 10));
  });
}
