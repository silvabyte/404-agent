/** Read the unit: projects, patterns and folders. */
import { Effect } from "effect";
import { z } from "zod";
import { padLabel } from "../../formats/pads";
import { info, notes } from "../../formats/pattern";
import { loadProject } from "../../live/device";
import { describePattern, readPattern } from "../playing";
import { PadLabel, Project, READS } from "../schemas";
import { ok, type Kit } from "../tool";

export function readTools(kit: Kit) {
  const { session, tool } = kit;

  tool("project", {
    title: "Project overview",
    description: "A project's name, settings, named pads, pattern slots, and any DOOM OS data. Use read_pad for one pad's settings.",
    inputSchema: z.object({ project: Project }),
    annotations: READS,
  }, function* ({ project }) {
    yield* session.ensure();
    const proj = yield* kit.project(project);
    const p = yield* loadProject(yield* session.requireClient(), proj, 160);
    const settings = yield* Effect.orElseSucceed(session.projectSettings(proj), () => null);
    return ok({
      project: p.project,
      name: settings?.name || p.name,
      tempo: settings?.tempo ?? p.tempo,
      settings,
      pads: session.livePadNamesFor(proj, p.padNames).map((n, i) => ({ pad: padLabel(i), name: n.trim() })).filter((x) => x.name),
      patterns: p.patterns.map((x) => ({ slot: padLabel(x.slot), ...(x.pattern ? { bars: info(x.pattern).bars, notes: notes(x.pattern).length } : { unreadable: true }) })),
      nonStockData: p.nonStock,
    });
  });

  tool("read_pattern", {
    title: "Read a pattern",
    description: "A pattern from the unit as step notes (the shape write_pattern and play_pattern take) and a step grid.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot, A1..J16"), project: Project }),
    annotations: READS,
  }, function* ({ slot, project }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const proj = yield* kit.project(project);
    const d = describePattern(session, yield* readPattern(client, proj, slot));
    return ok({ project: proj, slot: slot.toUpperCase(), bars: d.bars, beatsPerBar: d.beatsPerBar, offGridNotes: d.offGrid, notes: d.notes }, d.grid);
  });

  tool("list_files", {
    title: "List files on the unit",
    description: "List a folder on the unit (e.g. ROLAND/SP-404MKII/PROJECT_01) or SD card (e.g. SD:IMPORT).",
    inputSchema: z.object({ path: z.string().optional().describe("Default ROLAND/SP-404MKII") }),
    annotations: READS,
  }, function* ({ path }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const dir = path ?? "ROLAND/SP-404MKII";
    const entries = yield* client.listDir(dir);
    const out = [];
    for (const e of entries.slice(0, 300)) out.push({ name: e.name, dir: e.isDir, size: e.isDir ? undefined : (yield* client.stat(`${dir}/${e.name}`))?.size });
    return ok({ path: dir, entries: out, truncated: entries.length > 300 });
  });
}
