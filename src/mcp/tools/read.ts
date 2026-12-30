/** Read the unit: projects, patterns and folders. */
import { z } from "zod";
import { padLabel } from "../../formats/pads";
import { info, notes } from "../../formats/pattern";
import { instrumentOf } from "../../doomos/instruments";
import { findFiles } from "../../device/search";
import { loadProject } from "../../live/device";
import { BANKS } from "../../formats/pads";
import { patternToSteps } from "../../formats/steps";
import { briefSettings } from "../brief";
import { drawPattern, listNotes, readPattern } from "../playing";
import { AsNotes, Bank, PadLabel, Project, READS } from "../schemas";
import { fail, ok, type Kit } from "../tool";

export function readTools(kit: Kit) {
  const { session, tool } = kit;

  tool("project", {
    title: "Project overview",
    description: "A project's name, settings, pads that have a sound (by name, with the DOOM OS instrument on them), and pattern slots. Use read_pad for one pad's settings.",
    inputSchema: z.object({ project: Project, bank: Bank.optional().describe("Only this bank's pads and patterns") }),
    annotations: READS,
  }, function* ({ project, bank }) {
    yield* session.ensure();
    const proj = yield* kit.project(project);
    const p = yield* loadProject(yield* session.requireClient(), proj, 160);
    const inBank = ([label]: [string, unknown]) => !bank || label.startsWith(bank);
    const on = yield* session.instrumentsOn(proj);
    return ok({
      project: p.project,
      ...briefSettings(p.settings),
      tempoNow: yield* session.view.tempoNow(proj),
      pads: Object.fromEntries(p.padNames.map((name, i): [string, string] => [padLabel(i), name && on.has(i) ? `${name} (${instrumentOf(on.get(i)!.type).name})` : name]).filter(([, name]) => name).filter(inBank)),
      patterns: Object.fromEntries(p.patterns.map((x): [string, string] => [padLabel(x.slot), x.pattern ? `${info(x.pattern).bars} bar(s), ${notes(x.pattern).length} notes` : "unreadable"]).filter(inBank)),
      nonStockData: p.nonStock,
    });
  });

  tool("read_pattern", {
    title: "Read a pattern",
    description: "A pattern from the unit as a step grid, which write_pattern and play_pattern take. To change one, use write_pattern with startFrom, which keeps the rest exact.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot, A1..J16"), project: Project, notes: AsNotes }),
    annotations: READS,
  }, function* ({ slot, project, notes: list }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const proj = yield* kit.project(project);
    const p = yield* readPattern(client, proj, slot), { bars, beatsPerBar, offGrid } = patternToSteps(p);
    return ok({ project: proj, slot: slot.toUpperCase(), bars, beatsPerBar, offGridNotes: offGrid, ...(list ? { notes: listNotes(p) } : {}) }, yield* drawPattern(session, p, proj));
  });

  tool("list_files", {
    title: "List files on the unit",
    description: "List a folder on the unit (e.g. ROLAND/SP-404MKII/PROJECT_01) or SD card (e.g. SD:IMPORT), 100 entries at a time: folders, and files with their size in bytes. To look for something, use find_files.",
    inputSchema: z.object({
      path: z.string().optional().describe("Default ROLAND/SP-404MKII"),
      offset: z.number().int().min(0).optional().describe("Skip this many entries, to see the next page"),
      limit: z.number().int().min(1).max(300).optional().describe("Default 100"),
    }),
    annotations: READS,
  }, function* ({ path, offset, limit }) {
    yield* session.ensure();
    const client = yield* session.requireClient();
    const dir = path ?? "ROLAND/SP-404MKII";
    const entries = yield* client.listDir(dir);
    const from = offset ?? 0, next = from + (limit ?? 100), page = entries.slice(from, next);
    const files: Record<string, number | null> = {};
    for (const e of page) if (!e.isDir) files[e.name] = (yield* client.stat(`${dir}/${e.name}`))?.size ?? null;
    return ok({ path: dir, total: entries.length, folders: page.filter((e) => e.isDir).map((e) => e.name), files, ...(entries.length > next ? { nextOffset: next } : {}) });
  });

  tool("find_files", {
    title: "Search the SD card",
    description: "Find sounds and folders on the SD card (or the unit's storage) by words in their path, like \"909 kick\". Give a result to load_sample, or a folder (it ends in /) to load_kit. Big cards take a while: search a folder to go faster.",
    inputSchema: z.object({
      query: z.string().min(1).max(100).describe("Words that all have to be in the path, in any order"),
      path: z.string().optional().describe("Folder to search, default SD:IMPORT"),
      limit: z.number().int().min(1).max(200).optional().describe("Default 25"),
    }),
    annotations: READS,
  }, function* ({ query, path, limit }) {
    yield* session.ensure();
    const root = path ?? "SD:IMPORT";
    if (!/[\p{L}\p{N}]/u.test(query)) return fail("give at least one word to look for");
    // Under the 60 s that clients wait for an answer.
    const r = yield* findFiles(yield* session.requireClient(), root, query, { limit: limit ?? 25, budgetMs: 40_000 });
    return ok({
      path: root, found: r.found.map((f) => `${f.path}${f.folder ? "/" : ""}`), foldersSearched: r.searched,
      ...(r.left ? { note: `Stopped with ${r.left} folder(s) not looked in. For more, search one folder (path) or use other words.` } : {}),
    });
  });
}
