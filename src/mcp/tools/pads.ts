/** Pad settings and actions. */
import { z } from "zod";
import type { PadEdit } from "../../formats/padblock";
import { CHANGES, padIndex, PadLabel, PadSettings, PLAYS, Project, READS } from "../schemas";
import { ok, type Kit } from "../tool";

export function padTools(kit: Kit) {
  const { session, tool } = kit;
  const { changed } = kit.audio;

  tool("read_pad", {
    title: "Read a pad's settings",
    description: "All of one pad's settings, in the names set_pad takes.",
    inputSchema: z.object({ pad: PadLabel, project: Project }),
    annotations: READS,
  }, function* ({ pad, project }) { return ok(yield* session.readPad(yield* kit.project(project), yield* padIndex(pad))); });

  tool("set_pad", {
    title: "Change a pad's settings",
    description: "Change any of a pad's settings (only the ones you give). read_pad shows them all. Undoable.",
    inputSchema: z.object({ pad: PadLabel, project: Project, settings: PadSettings }),
    annotations: CHANGES,
  }, function* ({ pad, project, settings }) {
    const r = yield* session.editPad(yield* kit.project(project), yield* padIndex(pad), settings as PadEdit);
    const { change, ...rest } = r;
    return ok({ ...rest, ...changed(change) });
  });

  tool("pad_action", {
    title: "Truncate, normalize, emphasis or clear a pad",
    description: "Truncate (cut to start/end points), normalize, emphasis, or delete (clear the pad). Undoable.",
    inputSchema: z.object({ pad: PadLabel, action: z.enum(["truncate", "normalize", "emphasis", "delete"]), project: Project }),
    annotations: CHANGES,
  }, function* ({ pad, action, project }) {
    const r = yield* session.padOperation(yield* kit.project(project), yield* padIndex(pad), action);
    const { change, ...rest } = r;
    return ok({ ...rest, ...changed(change) });
  });

  tool("move_pad", {
    title: "Move or swap pads",
    description: "Swap two pads (exchange), or move one onto another (overwrite: replaces the destination, empties the source). Undoable.",
    inputSchema: z.object({ from: PadLabel, to: PadLabel, mode: z.enum(["overwrite", "exchange"]).optional().describe("Default exchange"), project: Project }),
    annotations: CHANGES,
  }, function* ({ from, to, mode, project }) {
    const r = yield* session.movePad(yield* kit.project(project), yield* padIndex(from), yield* padIndex(to), mode ?? "exchange");
    const { change, ...rest } = r;
    return ok({ ...rest, ...changed(change) });
  });

  tool("preview_pad", {
    title: "Preview a pad over USB serial",
    description: "Play a pad for a moment over the serial link. Works without MIDI.",
    inputSchema: z.object({ pad: PadLabel, ms: z.number().int().min(50).max(10000).optional().describe("How long to hold it, default 800") }),
    annotations: PLAYS,
  }, function* ({ pad, ms }) {
    yield* session.ensure();
    yield* (yield* session.requireClient()).preview(yield* padIndex(pad), ms ?? 800);
    return ok({ previewed: pad.toUpperCase() });
  });
}
