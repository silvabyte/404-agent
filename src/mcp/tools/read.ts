/** Read the unit: projects, patterns and folders. */
import { z } from "zod";
import { padLabel } from "../../formats/pads";
import { info, notes } from "../../formats/pattern";
import { instrumentOf } from "../../doomos/instruments";
import { findFiles } from "../../device/search";
import { loadProject } from "../../live/device";
import { describePattern, readPattern } from "../playing";
import { PadLabel, Project, READS } from "../schemas";
import { fail, ok, type Kit } from "../tool";

export function readTools(kit: Kit) {
  const { session, tool } = kit;

  tool("project", {
    title: "Project overview",
    description: "A project's name, settings, named pads and the DOOM OS instruments on them, and pattern slots. Use read_pad for one pad's settings.",
    inputSchema: z.object({ project: Project }),
    annotations: READS,
  }, function* ({ project }) {
    yield* session.ensure();
    const proj = yield* kit.project(project);
    const p = yield* loadProject(yield* session.requireClient(), proj, 160);
    const on = yield* session.instrumentsOn(proj);
    return ok({
      project: p.project,
      name: p.settings.name,
      tempo: p.settings.tempo,
      tempoNow: yield* session.view.tempoNow(proj),
      settings: p.settings,
      pads: p.padNames.map((name, i) => ({ pad: padLabel(i), name, ...(on.has(i) ? { instrument: instrumentOf(on.get(i)!.type).name } : {}) })).filter((x) => x.name),
      patterns: p.patterns.map((x) => ({ slot: padLabel(x.slot), ...(x.pattern ? { bars: info(x.pattern).bars, notes: notes(x.pattern).length } : { unreadable: true }) })),
      nonStockData: p.nonStock,
    });
  });

  tool("read_pattern", {
    title: "Read a pattern",
    description: "A pattern from the unit as step notes and as a step grid. write_pattern and play_pattern take either.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot, A1..J16"), project: Project }),
    annotations: READS,
  }, function* ({ slot, project }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const proj = yield* kit.project(project);
    const d = yield* describePattern(session, yield* readPattern(client, proj, slot), proj);
    return ok({ project: proj, slot: slot.toUpperCase(), bars: d.bars, beatsPerBar: d.beatsPerBar, offGridNotes: d.offGrid, notes: d.notes }, d.grid);
  });

  tool("list_files", {
    title: "List files on the unit",
    description: "List a folder on the unit (e.g. ROLAND/SP-404MKII/PROJECT_01) or SD card (e.g. SD:IMPORT), 300 entries at a time. To look for something, use find_files.",
    inputSchema: z.object({
      path: z.string().optional().describe("Default ROLAND/SP-404MKII"),
      offset: z.number().int().min(0).optional().describe("Skip this many entries, to see the next page"),
    }),
    annotations: READS,
  }, function* ({ path, offset }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const dir = path ?? "ROLAND/SP-404MKII";
    const entries = yield* client.listDir(dir);
    const out = [], from = offset ?? 0, next = from + 300;
    for (const e of entries.slice(from, next)) out.push({ name: e.name, dir: e.isDir, size: e.isDir ? undefined : (yield* client.stat(`${dir}/${e.name}`))?.size });
    return ok({ path: dir, total: entries.length, entries: out, truncated: entries.length > next, ...(entries.length > next ? { nextOffset: next } : {}) });
  });

  tool("find_files", {
    title: "Search the SD card",
    description: "Find sounds and folders on the SD card (or the unit's storage) by words in their path, like \"909 kick\". Give a result's path to load_sample, or a folder's to load_kit. Big cards take a while: search a folder to go faster.",
    inputSchema: z.object({
      query: z.string().min(1).max(100).describe("Words that all have to be in the path, in any order"),
      path: z.string().optional().describe("Folder to search, default SD:IMPORT"),
      limit: z.number().int().min(1).max(300).optional().describe("Default 50"),
    }),
    annotations: READS,
  }, function* ({ query, path, limit }) {
    yield* session.ensure();
    const root = path ?? "SD:IMPORT";
    if (!/[\p{L}\p{N}]/u.test(query)) return fail("give at least one word to look for");
    // Under the 60 s that clients wait for an answer.
    const r = yield* findFiles(yield* session.requireClient(), root, query, { limit: limit ?? 50, budgetMs: 40_000 });
    return ok({
      path: root, found: r.found, foldersSearched: r.searched,
      ...(r.left ? { note: `Stopped with ${r.left} folder(s) not looked in. For more, search one folder (path) or use other words.` } : {}),
    });
  });
}
