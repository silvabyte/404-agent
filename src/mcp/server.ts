/**
 * The MCP server: exposes a LiveSession to whatever agent connects (Claude Code, or any MCP
 * client). Tools are primitives (see, measure, play, read, write); the agent decides what
 * to do with them.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WriteRefused } from "../device/safety";
import { renderGrid } from "../formats/grid";
import { padLabel, parsePadLabel, patternFileName, projectDir } from "../formats/pads";
import { info, notes, parsePattern, type Pattern } from "../formats/pattern";
import { patternToSteps, stepsToPattern } from "../formats/steps";
import { snapshotProject } from "../projects/snapshot";
import { DeviceUnavailable, loadProject } from "../live/device";
import type { LiveEventType } from "../live/events";
import type { LiveSession } from "../live/session";
import { guide, INSTRUCTIONS } from "./guide";

export interface ServerOptions {
  version: string;
  /** Local git store for snapshots. */
  storeDir: () => string;
}

type Content = { type: "text"; text: string };
type Result = { content: Content[]; isError?: boolean };

const json = (v: unknown) => JSON.stringify(v);
const ok = (data: unknown, ...extra: string[]): Result => ({ content: [{ type: "text", text: typeof data === "string" ? data : json(data) }, ...extra.map((text) => ({ type: "text" as const, text }))] });
const fail = (msg: string): Result => ({ content: [{ type: "text", text: msg }], isError: true });

/** Expected failures (no unit, refused write, bad input) become tool errors the agent can read and act on. */
function guarded<A>(fn: (args: A) => Promise<Result> | Result): (args: A) => Promise<Result> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e) {
      if (e instanceof WriteRefused) return fail(`Refused: ${e.message}`);
      if (e instanceof DeviceUnavailable) return fail(`Unit unavailable: ${e.message}`);
      return fail(e instanceof Error ? e.message : String(e));
    }
  };
}

const PadLabel = z.string().describe("Pad label, A1..J16 (bank letter + pad number)");
const StepNote = z.object({
  step: z.number().int().min(0).describe("16th-note step from 0 (16 per 4/4 bar)"),
  pad: PadLabel,
  velocity: z.number().int().min(1).max(127).optional().describe("1-127, default 110"),
  lengthSteps: z.number().int().min(1).optional().describe("Gate length in 16th steps, default 1"),
});
const Bars = z.number().int().min(1).max(64).describe("Pattern length in bars (4/4)");
const Project = z.number().int().min(1).max(16).optional().describe("Project 1-16 (default: the unit's current project)");
const EVENT_TYPES = ["pad", "midi", "transport", "selection", "agent", "device-error", "connection"] as const;

const MidiMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("note_on"), channel: z.number().int().min(1).max(16), note: z.number().int().min(0).max(127), velocity: z.number().int().min(0).max(127) }),
  z.object({ type: z.literal("note_off"), channel: z.number().int().min(1).max(16), note: z.number().int().min(0).max(127) }),
  z.object({ type: z.literal("cc"), channel: z.number().int().min(1).max(16), controller: z.number().int().min(0).max(127), value: z.number().int().min(0).max(127) }),
  z.object({ type: z.literal("program_change"), channel: z.number().int().min(1).max(16), program: z.number().int().min(0).max(127) }),
  z.object({ type: z.enum(["start", "stop", "continue"]) }),
]);

export function createServer(session: LiveSession, opts: ServerOptions): McpServer {
  const server = new McpServer({ name: "sp404", title: "SP-404MKII live", version: opts.version }, { instructions: INSTRUCTIONS });

  const currentProject = async (given?: number): Promise<number> => {
    if (given) return given;
    return (await session.requireClient().status()).project + 1;
  };
  const names = () => Object.fromEntries(session.padNames.map((n, i) => [i, n]));
  const describe = (p: Pattern) => ({ ...patternToSteps(p), grid: renderGrid(p, names()) });

  // ---------------------------------------------------------------- see

  server.registerTool("status", {
    title: "Unit status",
    description: "What's connected (serial, MIDI, simulated?), firmware mode, the unit's current project/bank/pad, project tempo, whether device writes are enabled, what's playing, and the current event cursor.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async () => ok(await session.status())));

  server.registerTool("events", {
    title: "Live events",
    description:
      "The live timeline: pad hits (with velocity), knobs/CC and other MIDI from the unit, transport, project/bank changes, and actions taken through this server. " +
      "Pass the returned cursor as `since` to get only newer events. Set waitMs to long-poll: the call returns as soon as something new happens, or after waitMs. " +
      "Without `since`, returns the most recent `limit` events (or, with waitMs, waits for the next ones).",
    inputSchema: z.object({
      since: z.number().int().min(0).optional().describe("Return events with seq greater than this (the cursor from the last call)"),
      waitMs: z.number().int().min(0).max(60000).optional().describe("Long-poll: wait up to this long for a new event (default 0)"),
      types: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types"),
      limit: z.number().int().min(1).max(2000).optional().describe("At most this many (the newest), default 200"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ since, waitMs, types, limit }) => {
    void session.ensure();
    const t = types as LiveEventType[] | undefined;
    // No cursor: with waitMs, wait for what happens next; without, show the recent past.
    const base = since ?? (waitMs ? session.events.cursor : Math.max(0, session.events.cursor - (limit ?? 200)));
    const got = waitMs ? await session.events.wait(base, waitMs, t) : session.events.since(base, { types: t });
    const list = got.slice(-(limit ?? 200));
    const cursor = list.length ? Math.max(session.events.cursor, list.at(-1)!.seq) : session.events.cursor;
    const lines = list.map((e) => JSON.stringify(e));
    return ok(`cursor: ${cursor}\nevents: ${list.length}${got.length > list.length ? ` (${got.length - list.length} older ones skipped)` : ""}\n${lines.join("\n")}`);
  }));

  server.registerTool("analyze_playing", {
    title: "Measure recent playing",
    description:
      "Measurements over the last N seconds of pad hits: tempo (MIDI clock, given, or estimated), mean offset and spread against a swing-aware 16th grid, swing %, per-pad timing and the pad furthest off the others, velocity stats, repeated phrases, pads used, and a quantised step-grid transcription. Numbers only; interpreting them is up to you.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window length, default 16"),
      bpm: z.number().min(30).max(300).optional().describe("Grid tempo if you know it (otherwise MIDI clock or an estimate)"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ seconds, bpm }) => {
    const r = session.analyze(seconds ?? 16, bpm);
    const { grid, ...rest } = r;
    return ok(rest, ...(grid ? [`Transcription (16th grid):\n${grid}`] : []));
  }));

  server.registerTool("capture_playing", {
    title: "Capture recent playing as a pattern",
    description: "Quantise the last N seconds of pad hits into a pattern, save it locally as .BIN (the unit's format) and .mid, and return it as step notes you can edit, play back, or write to the unit.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional(),
      bars: z.number().int().min(1).max(16).optional().describe("Force a length (default: fit 1/2/4/8/16 bars)"),
      name: z.string().max(64).optional().describe("Local file name (no extension)"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ seconds, bpm, bars, name }) => {
    const c = session.capture(seconds ?? 16, bpm, bars ?? 0, name);
    const d = describe(c.pattern);
    return ok({ bpm: c.bpm, files: c.files, bars: d.bars, notes: d.notes }, d.grid);
  }));

  // ---------------------------------------------------------------- read

  server.registerTool("project", {
    title: "Project overview",
    description: "A project's name, tempo, named pads (sample names) and the pattern slots it has, plus any non-stock data (DOOM OS).",
    inputSchema: z.object({ project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ project }) => {
    await session.ensure();
    const p = await loadProject(session.requireClient(), await currentProject(project), 160);
    return ok({
      project: p.project,
      name: p.name,
      tempo: p.tempo,
      pads: p.padNames.map((n, i) => ({ pad: padLabel(i), name: n.trim() })).filter((x) => x.name),
      patterns: p.patterns.map((x) => ({ slot: padLabel(x.slot), ...(x.pattern ? { bars: info(x.pattern).bars, notes: notes(x.pattern).length } : { unreadable: true }) })),
      nonStockData: p.nonStock,
    });
  }));

  server.registerTool("read_pattern", {
    title: "Read a pattern",
    description: "A pattern from the unit as step notes (the same shape write_pattern and play_pattern take) plus a step grid.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot, A1..J16"), project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ slot, project }) => {
    await session.ensure();
    const client = session.requireClient();
    const proj = await currentProject(project);
    const path = `${projectDir(proj)}/PTN/${patternFileName(parsePadLabel(slot))}`;
    if (!(await client.stat(path))) return fail(`project ${proj} has no pattern ${slot.toUpperCase()}`);
    const d = describe(parsePattern(await client.readFile(path)));
    return ok({ project: proj, slot: slot.toUpperCase(), bars: d.bars, beatsPerBar: d.beatsPerBar, offGridNotes: d.offGrid, notes: d.notes }, d.grid);
  }));

  server.registerTool("list_files", {
    title: "List files on the unit",
    description: "List a directory on the unit's internal storage (e.g. ROLAND/SP-404MKII/PROJECT_01) or SD card (prefix SD:, e.g. SD:IMPORT).",
    inputSchema: z.object({ path: z.string().optional().describe("Default ROLAND/SP-404MKII") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ path }) => {
    await session.ensure();
    const client = session.requireClient();
    const dir = path ?? "ROLAND/SP-404MKII";
    const entries = await client.listDir(dir);
    const out = [];
    for (const e of entries.slice(0, 300)) out.push({ name: e.name, dir: e.isDir, size: e.isDir ? undefined : (await client.stat(`${dir}/${e.name}`))?.size });
    return ok({ path: dir, entries: out, truncated: entries.length > 300 });
  }));

  // ---------------------------------------------------------------- play

  server.registerTool("trigger_pads", {
    title: "Play pads",
    description: "Hit pads on the unit over USB MIDI, now or at offsets (ms) from now. Good for demonstrating, call-and-response, or auditioning sounds.",
    inputSchema: z.object({
      hits: z.array(z.object({
        pad: PadLabel,
        velocity: z.number().int().min(1).max(127).optional(),
        atMs: z.number().int().min(0).max(30000).optional().describe("Delay from now in ms, default 0"),
      })).min(1).max(256),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async ({ hits }) => ok({ played: await session.trigger(hits) })));

  server.registerTool("play_pattern", {
    title: "Play a pattern",
    description: "Play a pattern on the unit over USB MIDI, in the background (returns immediately; stop with stop_playback). Source: step notes you write, a slot on the unit, or a local .BIN file. Nothing is written to the unit.",
    inputSchema: z.object({
      notes: z.array(StepNote).optional(),
      bars: Bars.optional().describe("Required with notes"),
      slot: PadLabel.optional().describe("Or: a pattern slot on the unit"),
      project: Project,
      file: z.string().optional().describe("Or: a local .BIN pattern file"),
      bpm: z.number().min(30).max(300).optional().describe("Default: the project tempo"),
      loops: z.number().int().min(1).max(64).optional().describe("Default 2"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async (a) => {
    await session.ensure();
    let p: Pattern;
    let what: string;
    let dropped = 0;
    if (a.notes) {
      if (!a.bars) return fail("bars is required with notes");
      ({ pattern: p, dropped } = stepsToPattern(a.notes, a.bars));
      what = `${a.notes.length} notes`;
    } else if (a.slot) {
      const proj = await currentProject(a.project);
      p = parsePattern(await session.requireClient().readFile(`${projectDir(proj)}/PTN/${patternFileName(parsePadLabel(a.slot))}`));
      what = `pattern ${a.slot.toUpperCase()} of project ${proj}`;
    } else if (a.file) {
      p = parsePattern(readFileSync(a.file));
      what = a.file;
    } else return fail("give notes+bars, slot, or file");
    const bpm = a.bpm ?? session.project?.tempo ?? 90;
    const loops = a.loops ?? 2;
    await session.play(p, bpm, loops, what);
    const seconds = Math.round((info(p).endTick / 480) * (60 / bpm) * loops * 10) / 10;
    return ok({ playing: what, bpm, loops, seconds, droppedNotes: dropped }, renderGrid(p, names()));
  }));

  server.registerTool("stop_playback", {
    title: "Stop playback",
    description: "Stop a pattern started with play_pattern (releases any sounding notes).",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, guarded(async () => ok({ stopped: await session.stop() })));

  server.registerTool("send_midi", {
    title: "Send MIDI",
    description: "Send MIDI messages to the unit (note on/off, CC, program change, start/stop/continue). What CCs do depends on the unit's MIDI settings; see the SP-404MKII MIDI implementation chart.",
    inputSchema: z.object({ messages: z.array(MidiMessage).min(1).max(256) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async ({ messages }) => ok({ sent: await session.sendMidi(messages) })));

  server.registerTool("select_project", {
    title: "Switch project",
    description: "Switch the unit to another project (1-16). Playback on the unit stops for a moment.",
    inputSchema: z.object({ project: z.number().int().min(1).max(16) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async ({ project }) => { await session.selectProject(project); return ok({ selected: project }); }));

  // ---------------------------------------------------------------- keep

  server.registerTool("save_pattern", {
    title: "Save a pattern locally",
    description: "Save step notes as a local .BIN (the unit's pattern format) and .mid (for a DAW). Nothing is written to the unit.",
    inputSchema: z.object({ notes: z.array(StepNote), bars: Bars, name: z.string().min(1).max(64), bpm: z.number().min(30).max(300).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ notes: ns, bars, name, bpm }) => {
    const { pattern, dropped } = stepsToPattern(ns, bars);
    return ok({ files: session.savePattern(pattern, bpm ?? session.project?.tempo ?? 90, name), droppedNotes: dropped }, renderGrid(pattern, names()));
  }));

  server.registerTool("snapshot", {
    title: "Back up a project (git)",
    description: "Pull a project off the unit (read-only) into the local git store, with patterns rendered as step grids, and commit. Do this before writing to a project.",
    inputSchema: z.object({ project: Project, withSamples: z.boolean().optional().describe("Also pull .SMP audio (slow)"), message: z.string().max(200).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ project, withSamples, message }) => {
    await session.ensure();
    const r = await snapshotProject(session.requireClient(), await currentProject(project), opts.storeDir(), { withSamples, message });
    return ok({ dir: r.dir, files: r.files, commit: r.commit ?? "(no changes since last snapshot)", nonStockData: r.unknown });
  }));

  server.registerTool("history", {
    title: "Snapshot history",
    description: "The local snapshot store's git log (which files changed in each snapshot).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(({ limit }) => {
    const store = opts.storeDir();
    if (!existsSync(join(store, ".git"))) return ok("no snapshots yet");
    const r = spawnSync("git", ["-C", store, "log", `-${limit ?? 20}`, "--stat", "--format=%h %ad %s", "--date=iso"], { encoding: "utf8" });
    return ok(r.stdout || r.stderr);
  }));

  // ---------------------------------------------------------------- write (opt-in)

  server.registerTool("write_pattern", {
    title: "Write a pattern to the unit",
    description:
      "Write step notes into a pattern slot on the unit. Only works if the human started the server with --allow-writes (status shows writes.enabled); refused under DOOM OS unless they also passed --doomos-pattern-writes. " +
      "Writing into the current project briefly switches projects so the unit reloads it. Overwrites the slot: snapshot first.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot A1..J16"), notes: z.array(StepNote), bars: Bars, project: Project }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, guarded(async ({ slot, notes: ns, bars, project }) => {
    await session.ensure();
    const { pattern, dropped } = stepsToPattern(ns, bars);
    const proj = await currentProject(project);
    const path = await session.writePattern(proj, parsePadLabel(slot), pattern);
    return ok({ wrote: path, project: proj, slot: slot.toUpperCase(), droppedNotes: dropped }, renderGrid(pattern, names()));
  }));

  server.registerTool("import_audio", {
    title: "Send audio to the unit's IMPORT folder",
    description: "Copy a local audio file (wav/aif/flac/mp3) to SD:IMPORT on the unit, where its IMPORT browser finds it. Needs --allow-writes.",
    inputSchema: z.object({ path: z.string().describe("Local file path"), name: z.string().max(64).optional().describe("File name on the card") }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async ({ path, name }) => ok({ wrote: await session.importAudio(path, name) })));

  // ---------------------------------------------------------------- context

  server.registerResource("guide", "sp404://guide", {
    title: "SP-404MKII live connection guide",
    description: "Pads, MIDI mapping, what events mean, write rules, firmware notes (stock 5.52 / DOOM OS) and limits.",
    mimeType: "text/markdown",
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: guide(session.firmware) }] }));

  // Starting points, not modes: each is just a first message the human can send.
  const starter = (name: string, title: string, text: (focus?: string) => string) =>
    server.registerPrompt(name, {
      title,
      description: `${title}, live on the connected SP-404MKII`,
      argsSchema: z.object({ focus: z.string().optional().describe("Anything specific") }),
    }, ({ focus }) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: text(focus) } }] }));

  starter("jam", "Jam with me", (f) => `Let's jam on my SP-404MKII. Check status and the project's pads, then listen to what I play (events with waitMs) and answer musically with trigger_pads or play_pattern.${f ? ` ${f}` : ""}`);
  starter("coach", "Coach my playing", (f) => `Watch me play my SP-404MKII and coach me in real time: long-poll events, use analyze_playing every few bars, and give one short, concrete note at a time.${f ? ` Focus: ${f}.` : ""}`);
  starter("teach", "Teach me something", (f) => `Teach me ${f ?? "a technique"} on my SP-404MKII. Demonstrate on the unit with trigger_pads/play_pattern, then have me try it and check what I played with events and analyze_playing.`);
  starter("produce", "Produce with me", (f) => `Help me build a track on my SP-404MKII. Look at the project (pads, patterns), suggest and audition ideas with play_pattern, and save the keepers${f ? `. Idea: ${f}` : ""}.`);

  return server;
}
