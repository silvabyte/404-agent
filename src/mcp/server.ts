/**
 * The MCP server: exposes a LiveSession to whatever agent connects (Claude Code, or any MCP
 * client). Tools are primitives (see, measure, play, read, change, undo); the agent decides
 * what to do with them. Every change to the unit is versioned; only firmware is off limits.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WriteRefused } from "../device/safety";
import { renderGrid } from "../formats/grid";
import { padLabel, parsePadLabel, patternFileName, projectDir } from "../formats/pads";
import { info, notes, parsePattern, type Pattern } from "../formats/pattern";
import { patternToSteps, stepsToPattern } from "../formats/steps";
import { snapshotProject } from "../projects/snapshot";
import { DeviceUnavailable, loadProject } from "../live/device";
import type { LiveEventType } from "../live/events";
import type { LiveSession, MidiOut } from "../live/session";
import { guide, INSTRUCTIONS } from "./guide";
import { decodeAudio, encodeWav, ffmpegToWav, frames as pcmFrames, parseWav, peakDb, smpToPcm, type Pcm } from "../audio/pcm";
import { renderSynth, type SynthSpec } from "../audio/synth";
import { BUS_FX, CHROMATIC, GROOVES, HUMANIZE, PLAY_MODES, type PadEdit } from "../formats/padblock";
import { BANKS } from "../formats/pads";
import { FX_TARGETS, type FxTarget } from "../history/unit";
import { smpPath } from "../history/keys";
import { ctrlNames, EFFECTS, effectName, effectNumber } from "../formats/effects";
import { analyzeSample, detectOnsets, equalChops, transientChops } from "../analysis/sample";

export interface ServerOptions {
  version: string;
  /** Local git store for snapshots. */
  storeDir: () => string;
  /** Where sounds made or exported on the host go. */
  soundsDir?: () => string;
}

type Content = { type: "text"; text: string };
type Result = { content: Content[]; isError?: boolean };

const json = (v: unknown) => JSON.stringify(v);
const ok = (data: unknown, ...extra: string[]): Result => ({ content: [{ type: "text", text: typeof data === "string" ? data : json(data) }, ...extra.map((text) => ({ type: "text" as const, text }))] });
const fail = (msg: string): Result => ({ content: [{ type: "text", text: msg }], isError: true });

/**
 * Expected failures (no unit, refused write, bad input) become tool errors the agent can read and act on.
 * Calls wait for the session's first connection attempt, which may still be running when the client connects.
 */
function guarded<A>(session: LiveSession, fn: (args: A, ctx: ServerContext) => Promise<Result> | Result): (args: A, ctx: ServerContext) => Promise<Result> {
  return async (args: A, ctx: ServerContext) => {
    try {
      await session.ready.catch(() => {});
      return await fn(args, ctx);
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
// Waits stay under 50 s: MCP SDK clients time requests out at 60 s by default.
const Listen = z.number().min(1).max(50).optional().describe("Wait this long first, while the person plays; the window defaults to this");
const listen = (s: number | undefined, ctx: ServerContext) => (s ? waitAWhile(s * 1000, ctx) : Promise.resolve());

/**
 * Wait `ms`, sending progress each second if the client asked for it (a progressToken), and stop
 * early if the client cancels the call.
 */
export async function waitAWhile(ms: number, ctx: ServerContext, message = "listening"): Promise<void> {
  const token = ctx.mcpReq._meta?.progressToken;
  const signal = ctx.mcpReq.signal;
  const end = Date.now() + ms;
  let tick = 0;
  while (!signal.aborted) {
    const left = end - Date.now();
    if (left <= 0) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); };
      const t = setTimeout(done, Math.min(left, 1000));
      signal.addEventListener("abort", done);
    });
    if (token !== undefined && !signal.aborted && Date.now() < end) {
      tick++;
      await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: tick, total: Math.ceil(ms / 1000), message: `${message}: ${Math.ceil((end - Date.now()) / 1000)} s left` } }).catch(() => {});
    }
  }
}
const EVENT_TYPES = ["pad", "midi", "transport", "selection", "agent", "device-error", "connection"] as const;

// One flat object rather than a union: some model providers reject oneOf/const in tool schemas.
const MIDI_FIELDS = {
  note_on: ["channel", "note", "velocity"],
  note_off: ["channel", "note"],
  cc: ["channel", "controller", "value"],
  program_change: ["channel", "program"],
  start: [], stop: [], continue: [],
} as const;
const b7 = () => z.number().int().min(0).max(127).optional();
const MidiMessage = z.object({
  type: z.enum(Object.keys(MIDI_FIELDS) as [keyof typeof MIDI_FIELDS, ...Array<keyof typeof MIDI_FIELDS>]),
  channel: z.number().int().min(1).max(16).optional().describe("1-16 (all but start/stop/continue)"),
  note: b7().describe("note_on/note_off"),
  velocity: b7().describe("note_on"),
  controller: b7().describe("cc"),
  value: b7().describe("cc"),
  program: b7().describe("program_change"),
});
type MidiIn = z.infer<typeof MidiMessage>;

function toMidiOut(m: MidiIn): MidiOut {
  const missing = MIDI_FIELDS[m.type].filter((f) => m[f] === undefined);
  if (missing.length) throw new Error(`${m.type} needs ${missing.join(", ")}`);
  return m as MidiOut;
}

export function createServer(session: LiveSession, opts: ServerOptions): McpServer {
  const server = new McpServer({ name: "sp404", title: "SP-404MKII live", version: opts.version }, { instructions: INSTRUCTIONS });

  const currentProject = async (given?: number): Promise<number> => {
    if (given) return given;
    return (await session.requireClient().status()).project + 1;
  };
  const names = () => Object.fromEntries(session.padNames.map((n, i) => [i, n]));

  /**
   * Listen for a take; returns the window to measure, in seconds. While a click from play_pattern
   * is still going, wait for it to end instead and measure from its start: this call may come a
   * few seconds into the take.
   */
  const hear = async (listenSeconds: number | undefined, seconds: number | undefined, ctx: ServerContext): Promise<number> => {
    const take = listenSeconds ? session.clickUnderWay() : null;
    if (!take) {
      await listen(listenSeconds, ctx);
      return seconds ?? listenSeconds ?? 16;
    }
    await waitAWhile(Math.min(50000, take.toMs + 30000 / take.bpm - Date.now()), ctx, "listening to the take");
    return Math.min(600, Math.max(seconds ?? 2, (Date.now() - take.fromMs) / 1000));
  };
  const describe = (p: Pattern) => ({ ...patternToSteps(p), grid: renderGrid(p, names()) });

  const PatternSource = {
    notes: z.array(StepNote).optional(),
    bars: Bars.optional().describe("Required with notes"),
    slot: PadLabel.optional().describe("Or: a pattern slot on the unit"),
    project: Project,
    file: z.string().optional().describe("Or: a local .BIN pattern file"),
  };
  /** A pattern from step notes, a slot on the unit, or a local .BIN file. */
  const resolvePattern = async (a: { notes?: z.infer<typeof StepNote>[]; bars?: number; slot?: string; project?: number; file?: string }): Promise<{ p: Pattern; what: string; dropped: number }> => {
    if (a.notes) {
      if (!a.bars) throw new Error("bars is required with notes");
      const { pattern, dropped } = stepsToPattern(a.notes, a.bars);
      return { p: pattern, what: `${a.notes.length} notes`, dropped };
    }
    if (a.slot) {
      await session.ensure();
      const proj = await currentProject(a.project);
      const path = `${projectDir(proj)}/PTN/${patternFileName(parsePadLabel(a.slot))}`;
      if (!(await session.requireClient().stat(path))) throw new Error(`project ${proj} has no pattern ${a.slot.toUpperCase()}`);
      return { p: parsePattern(await session.requireClient().readFile(path)), what: `pattern ${a.slot.toUpperCase()} of project ${proj}`, dropped: 0 };
    }
    if (a.file) return { p: parsePattern(readFileSync(a.file)), what: a.file, dropped: 0 };
    throw new Error("give notes+bars, slot, or file");
  };

  // ---------------------------------------------------------------- see

  server.registerTool("status", {
    title: "Unit status",
    description: "What's connected, firmware mode, current project/bank/pad, tempo, undo/redo depth, what's playing, and the event cursor.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async () => ok(await session.status())));

  server.registerTool("events", {
    title: "Live events",
    description:
      "Live events: pad hits, MIDI from the unit, transport, project/bank changes, and actions taken through this server. " +
      "Pass the returned cursor as `since` to get only new events. waitMs returns at the next event; listenMs collects everything for that long.",
    inputSchema: z.object({
      since: z.number().int().min(0).optional().describe("Return events with seq greater than this (the cursor from the last call)"),
      waitMs: z.number().int().min(0).max(50000).optional().describe("Long-poll: wait up to this long for a new event (default 0)"),
      listenMs: z.number().int().min(1).max(50000).optional().describe("Or: collect all events for this long, e.g. while the person plays a take"),
      types: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types"),
      limit: z.number().int().min(1).max(2000).optional().describe("At most this many (the newest), default 200"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ since, waitMs, listenMs, types, limit }, ctx) => {
    void session.ensure();
    const t = types as LiveEventType[] | undefined;
    // No cursor: when waiting or listening, return what happens next; otherwise, the recent past.
    const base = since ?? (waitMs || listenMs ? session.events.cursor : Math.max(0, session.events.cursor - (limit ?? 200)));
    if (listenMs) await waitAWhile(listenMs, ctx);
    const got = waitMs && !listenMs ? await session.events.wait(base, waitMs, t, ctx.mcpReq.signal) : session.events.since(base, { types: t });
    const list = got.slice(-(limit ?? 200));
    const cursor = list.length ? Math.max(session.events.cursor, list.at(-1)!.seq) : session.events.cursor;
    const lines = list.map((e) => JSON.stringify(e));
    return ok(`cursor: ${cursor}\nevents: ${list.length}${got.length > list.length ? ` (${got.length - list.length} older ones skipped)` : ""}\n${lines.join("\n")}`);
  }));

  server.registerTool("analyze_playing", {
    title: "Measure recent playing",
    description:
      "Measure the last N seconds of pad hits: tempo, timing against a 16th grid, swing, per-pad timing (and the pad most off), velocities, repeated phrases, and a step-grid transcription.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window length, default 16"),
      bpm: z.number().min(30).max(300).optional().describe("Grid tempo if you know it (otherwise MIDI clock or an estimate)"),
      listenSeconds: Listen,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ seconds, bpm, listenSeconds }, ctx) => {
    const r = session.analyze(await hear(listenSeconds, seconds, ctx), bpm);
    const { grid, ...rest } = r;
    return ok(rest, ...(grid ? [`Transcription (16th grid):\n${grid}`] : []));
  }));

  server.registerTool("capture_playing", {
    title: "Capture recent playing as a pattern",
    description: "Turn the last N seconds of pad hits into a pattern. Saves it locally as .BIN and .mid and returns step notes you can edit, play or write to the unit.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional(),
      bars: z.number().int().min(1).max(16).optional().describe("Force a length (default: fit 1/2/4/8/16 bars)"),
      name: z.string().max(64).optional().describe("Local file name (no extension)"),
      listenSeconds: Listen,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ seconds, bpm, bars, name, listenSeconds }, ctx) => {
    const c = session.capture(await hear(listenSeconds, seconds, ctx), bpm, bars ?? 0, name);
    const d = describe(c.pattern);
    return ok({ bpm: c.bpm, files: c.files, bars: d.bars, notes: d.notes }, d.grid);
  }));

  server.registerTool("compare_playing", {
    title: "Compare playing with a pattern",
    description:
      "Practice drills: compare the last N seconds of pad hits with a target pattern (step notes, a slot or a .BIN file). Returns a score, hits, misses and extra notes per pad, timing, accents, the most-missed steps and a grid. " +
      "If the take was played along with play_pattern (best with a click), timing is against that: early or late, and offBySteps if they came in off the beat.",
    inputSchema: z.object({
      ...PatternSource,
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional().describe("Tempo the person played at (default: what play_pattern played, MIDI clock, then the project tempo)"),
      listenSeconds: Listen,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async (a, ctx) => {
    const { p } = await resolvePattern(a);
    const { grid, ...report } = session.compare(await hear(a.listenSeconds, a.seconds, ctx), p, a.bpm);
    return ok(report, grid);
  }));

  // ---------------------------------------------------------------- read

  server.registerTool("project", {
    title: "Project overview",
    description: "A project's name, settings, named pads, pattern slots, and any DOOM OS data. Use read_pad for one pad's settings.",
    inputSchema: z.object({ project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ project }) => {
    await session.ensure();
    const proj = await currentProject(project);
    const p = await loadProject(session.requireClient(), proj, 160);
    const settings = await session.projectSettings(proj).catch(() => null);
    return ok({
      project: p.project,
      name: settings?.name || p.name,
      tempo: settings?.tempo ?? p.tempo,
      settings,
      pads: session.livePadNamesFor(proj, p.padNames).map((n, i) => ({ pad: padLabel(i), name: n.trim() })).filter((x) => x.name),
      patterns: p.patterns.map((x) => ({ slot: padLabel(x.slot), ...(x.pattern ? { bars: info(x.pattern).bars, notes: notes(x.pattern).length } : { unreadable: true }) })),
      nonStockData: p.nonStock,
    });
  }));

  server.registerTool("read_pattern", {
    title: "Read a pattern",
    description: "A pattern from the unit as step notes (the shape write_pattern and play_pattern take) and a step grid.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot, A1..J16"), project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ slot, project }) => {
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
    description: "List a folder on the unit (e.g. ROLAND/SP-404MKII/PROJECT_01) or SD card (e.g. SD:IMPORT).",
    inputSchema: z.object({ path: z.string().optional().describe("Default ROLAND/SP-404MKII") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ path }) => {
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
    description: "Hit pads on the unit, now or at offsets in ms.",
    inputSchema: z.object({
      hits: z.array(z.object({
        pad: PadLabel,
        velocity: z.number().int().min(1).max(127).optional(),
        atMs: z.number().int().min(0).max(30000).optional().describe("Delay from now in ms, default 0"),
      })).min(1).max(256),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(session, async ({ hits }) => ok({ played: await session.trigger(hits) })));

  server.registerTool("play_pattern", {
    title: "Play a pattern",
    description:
      "Play a pattern on the unit in the background: step notes, a slot on the unit, or a local .BIN file. " +
      "For a drill, add a click (clickPad, countIn) and muted: true so the person plays along; compare_playing then times them against the click. Stop with stop_playback. Writes nothing.",
    inputSchema: z.object({
      ...PatternSource,
      bpm: z.number().min(30).max(300).optional().describe("Default: the project tempo"),
      loops: z.number().int().min(1).max(64).optional().describe("Default 2"),
      clickPad: PadLabel.optional().describe("Pad to click with on each beat (a short sound: rim, hat, stick)"),
      countIn: z.number().int().min(0).max(4).optional().describe("Bars of click first, default 1 with clickPad"),
      click: z.boolean().optional().describe("Keep clicking while the pattern plays"),
      muted: z.boolean().optional().describe("Leave the pattern's notes out, so the person plays them"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(session, async (a) => {
    if ((a.click || a.countIn) && !a.clickPad) return fail("click and countIn need clickPad");
    if (a.muted && (!a.clickPad || (a.countIn === 0 && !a.click))) return fail("muted needs a click to play along with: clickPad, and countIn or click");
    await session.ensure();
    const { p, what, dropped } = await resolvePattern(a);
    const bpm = a.bpm ?? session.project?.tempo ?? 90;
    const loops = a.loops ?? 2;
    const clickPad = a.clickPad === undefined ? undefined : parsePadLabel(a.clickPad);
    const countIn = clickPad === undefined ? 0 : (a.countIn ?? 1);
    const len = await session.play(p, bpm, loops, what, { clickPad, countIn, click: a.click, muted: a.muted });
    const s1 = (ms: number) => Math.round(ms / 100) / 10;
    const clickOnly = clickPad !== undefined && (a.muted || !notes(p).length);
    const listenFor = Math.min(50, Math.ceil(Math.round(len.totalMs) / 1000) + 1);
    return ok({
      playing: !clickOnly ? what : notes(p).length ? `click only (${what})` : "click",
      bpm,
      loops,
      seconds: s1(len.totalMs),
      ...(countIn ? { countInSeconds: s1(len.countInMs) } : {}),
      droppedNotes: dropped,
      ...(clickPad === undefined ? {} : notes(p).length
        ? { next: `To score the take: compare_playing with listenSeconds ${listenFor}` }
        : { next: `To time playing over it: analyze_playing with listenSeconds ${listenFor}` }),
    }, renderGrid(p, names()));
  }));

  server.registerTool("stop_playback", {
    title: "Stop playback",
    description: "Stop play_pattern.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, guarded(session, async () => ok({ stopped: await session.stop() })));

  server.registerTool("send_midi", {
    title: "Send MIDI",
    description: "Send MIDI to the unit: note on/off, CC, program change, start/stop/continue.",
    inputSchema: z.object({ messages: z.array(MidiMessage).min(1).max(256) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(session, async ({ messages }) => ok({ sent: await session.sendMidi(messages.map(toMidiOut)) })));

  server.registerTool("select_project", {
    title: "Switch project",
    description: "Switch the unit to project 1-16. Playback stops for a moment.",
    inputSchema: z.object({ project: z.number().int().min(1).max(16) }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(session, async ({ project }) => { await session.selectProject(project); return ok({ selected: project }); }));

  // ---------------------------------------------------------------- keep

  server.registerTool("save_pattern", {
    title: "Save a pattern locally",
    description: "Save step notes on the computer as .BIN and .mid. Writes nothing to the unit.",
    inputSchema: z.object({ notes: z.array(StepNote), bars: Bars, name: z.string().min(1).max(64), bpm: z.number().min(30).max(300).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ notes: ns, bars, name, bpm }) => {
    const { pattern, dropped } = stepsToPattern(ns, bars);
    return ok({ files: session.savePattern(pattern, bpm ?? session.project?.tempo ?? 90, name), droppedNotes: dropped }, renderGrid(pattern, names()));
  }));

  server.registerTool("snapshot", {
    title: "Back up a project (git)",
    description: "Back up a whole project to the computer (a git repo). Changes are already undoable without this.",
    inputSchema: z.object({ project: Project, withSamples: z.boolean().optional().describe("Also pull .SMP audio (slow)"), message: z.string().max(200).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ project, withSamples, message }) => {
    await session.ensure();
    const r = await snapshotProject(session.requireClient(), await currentProject(project), opts.storeDir(), { withSamples, message });
    return ok({ dir: r.dir, files: r.files, commit: r.commit ?? "(no changes since last snapshot)", nonStockData: r.unknown });
  }));

  server.registerTool("history", {
    title: "Snapshot history",
    description: "List project backups.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, ({ limit }) => {
    const store = opts.storeDir();
    if (!existsSync(join(store, ".git"))) return ok("no snapshots yet");
    const r = spawnSync("git", ["-C", store, "log", `-${limit ?? 20}`, "--stat", "--format=%h %ad %s", "--date=iso"], { encoding: "utf8" });
    return ok(r.stdout || r.stderr);
  }));

  // ---------------------------------------------------------------- change the unit (all versioned: undo/redo)

  const changed = (r: { change: { id: number; commit: string; changed: string[]; drift: string[] } }) => (forgetAudio([...r.change.changed, ...r.change.drift]), {
    change: `#${r.change.id} (commit ${r.change.commit}; undo with undo)`,
    ...(r.change.drift.length ? { changedOnUnitBefore: r.change.drift } : {}),
  });
  const W = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
  const padIndex = (label: string) => parsePadLabel(label);

  server.registerTool("write_pattern", {
    title: "Write a pattern to the unit",
    description: "Write step notes into a pattern slot, replacing it. Undoable.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot A1..J16"), notes: z.array(StepNote), bars: Bars, project: Project }),
    annotations: W,
  }, guarded(session, async ({ slot, notes: ns, bars, project }) => {
    await session.ensure();
    const { pattern, dropped } = stepsToPattern(ns, bars);
    const proj = await currentProject(project);
    const r = await session.writePattern(proj, parsePadLabel(slot), pattern);
    return ok({ wrote: r.path, project: proj, slot: slot.toUpperCase(), droppedNotes: dropped, ...changed(r), ...(r.notes.length ? { notes: r.notes } : {}) }, renderGrid(pattern, names()));
  }));

  server.registerTool("delete_pattern", {
    title: "Delete a pattern",
    description: "Delete a pattern. Undoable.",
    inputSchema: z.object({ slot: PadLabel, project: Project }),
    annotations: W,
  }, guarded(session, async ({ slot, project }) => {
    const proj = await currentProject(project);
    const r = await session.deletePattern(proj, parsePadLabel(slot));
    return ok({ deleted: r.path, ...changed(r) });
  }));

  server.registerTool("write_chain", {
    title: "Write a pattern chain",
    description: "Write one of a project's 16 pattern chains: pattern slots in order and a repeat mode. Undoable.",
    inputSchema: z.object({
      chain: z.number().int().min(1).max(16).describe("Chain 1-16"),
      patterns: z.array(PadLabel).max(160).describe("Pattern slots in play order"),
      repeat: z.string().max(16).optional().describe('Repeat mode as the unit names it, e.g. "All" or "Off" (default "All")'),
      project: Project,
    }),
    annotations: W,
  }, guarded(session, async ({ chain, patterns, repeat, project }) => {
    const proj = await currentProject(project);
    const r = await session.writeChain(proj, chain - 1, { repeat: repeat ?? "All", current: 0, patterns: patterns.map(parsePadLabel) });
    return ok({ wrote: r.path, ...changed(r) });
  }));

  // ---------------------------------------------------------------- sounds

  const soundsDir = () => { const d = opts.soundsDir?.() ?? join(opts.storeDir(), "..", "sounds"); mkdirSync(d, { recursive: true }); return d; };
  const safeName = (n: string) => basename(n).replace(/[^\w.-]+/g, "_").replace(/\.wav$/i, "") || "sound";
  const Synth = z.object({
    seconds: z.number().min(0.01).max(60),
    layers: z.array(z.object({
      wave: z.enum(["sine", "triangle", "square", "saw", "noise"]),
      freq: z.number().min(1).max(20000).optional().describe("Start frequency Hz (default 220)"),
      freqEnd: z.number().min(1).max(20000).optional().describe("End frequency Hz (exponential sweep)"),
      sweepMs: z.number().min(1).max(60000).optional().describe("Sweep time (default the whole sound)"),
      gain: z.number().min(0).max(4).optional(),
      attackMs: z.number().min(0).max(10000).optional(),
      decayMs: z.number().min(1).max(60000).optional().describe("Exponential decay time constant; omit to sustain"),
      delayMs: z.number().min(0).max(60000).optional(),
      lowpassHz: z.number().min(10).max(24000).optional(),
      highpassHz: z.number().min(10).max(24000).optional(),
    })).min(1).max(16),
    drive: z.number().min(0.1).max(20).optional().describe("Soft-clip drive, default 1"),
    peakDb: z.number().min(-40).max(0).optional().describe("Normalise to this peak, default -1 dBFS"),
    stereo: z.boolean().optional(),
  }).describe("Built-in synth: layers of oscillators/noise with pitch sweeps, envelopes and filters (e.g. a kick = sine 160->45 Hz sweep 80 ms, decay 250 ms)");
  const describePcm = (p: Pcm) => ({ seconds: Math.round((pcmFrames(p) / p.rate) * 1000) / 1000, channels: p.channels, rate: p.rate, peakDb: peakDb(p) });

  /** Audio from a local file, a synth spec, or a file run through ffmpeg filters. */
  const sourceAudio = (a: { file?: string; synth?: SynthSpec; filters?: string }): { pcm: Pcm; source: string } => {
    if (a.synth) {
      let pcm = renderSynth(a.synth);
      if (a.filters) {
        const tmp = join(soundsDir(), `.synth-${process.pid}-${Date.now()}.wav`);
        writeFileSync(tmp, encodeWav(pcm));
        pcm = parseWav(ffmpegToWav(tmp, ["-af", a.filters, "-ar", "48000"]));
      }
      return { pcm, source: "a synthesised sound" };
    }
    if (a.file) {
      if (!existsSync(a.file)) throw new Error(`no such local file: ${a.file}`);
      const pcm = a.filters ? parseWav(ffmpegToWav(a.file, ["-af", a.filters, "-ar", "48000"])) : decodeAudio(a.file);
      return { pcm: pcm.channels > 2 ? decodeAudio(a.file) : pcm, source: basename(a.file) };
    }
    throw new Error("give file or synth");
  };

  server.registerTool("make_sound", {
    title: "Make or process a sound (on the computer)",
    description:
      "Make a WAV on the computer: synthesise one, or run a local file through ffmpeg filters (e.g. \"atrim=0:1.5,afade=t=out:st=1.2:d=0.3\"). Put it on a pad with load_sample.",
    inputSchema: z.object({
      name: z.string().min(1).max(64).describe("File name (no extension)"),
      synth: Synth.optional(),
      file: z.string().optional().describe("Local audio file to process"),
      filters: z.string().max(2000).optional().describe("ffmpeg -af filter chain"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async (a) => {
    const { pcm } = sourceAudio(a);
    const path = join(soundsDir(), `${safeName(a.name)}.wav`);
    writeFileSync(path, encodeWav(pcm));
    return ok({ path, ...describePcm(pcm) });
  }));

  const PadSettings = z.object({
    name: z.string().max(23).optional(),
    level: z.number().int().min(0).max(127).optional(),
    gate: z.boolean().optional(),
    loop: z.boolean().optional(),
    oneShot: z.boolean().optional().describe("Turning it on also turns gate and loop off, as the unit does"),
    fixedVelocity: z.boolean().optional(),
    chromatic: z.enum(CHROMATIC).optional(),
    playMode: z.enum(PLAY_MODES).optional(),
    pitchCoarse: z.number().int().min(-12).max(12).optional().describe("Semitones (vinyl off)"),
    pitchFine: z.number().int().min(-100).max(100).optional().describe("Cents (vinyl off)"),
    vinyl: z.boolean().optional(),
    bpmSync: z.boolean().optional(),
    bpm: z.number().min(40).max(200).optional().describe("The sample's own tempo"),
    timeStretch: z.number().min(50).max(150).optional().describe("Percent"),
    balance: z.number().int().min(13).max(115).optional().describe("Pan: 13 left, 64 centre, 115 right"),
    muteGroup: z.number().int().min(0).max(10).optional().describe("0 off"),
    padLink: z.number().int().min(0).max(10).optional().describe("0 off"),
    busFx: z.enum(BUS_FX).optional().describe("Which bus effect the pad goes through"),
    roll: z.number().int().min(0).max(10).optional().describe("Roll rate index, 0 off (2 = 1/4)"),
    attack: z.number().int().min(0).max(127).optional(),
    hold: z.number().int().min(1).max(100).optional(),
    release: z.number().int().min(0).max(127).optional(),
    groove: z.enum(GROOVES).optional(),
    rate: z.number().int().min(-7).max(7).optional(),
    humanize: z.enum(HUMANIZE).optional(),
    start: z.number().int().min(0).optional().describe("Start point, in sample frames (48 kHz)"),
    end: z.number().int().min(0).optional().describe("End point, in frames"),
    loopTop: z.number().int().min(0).optional().describe("Loop start, in frames"),
    chops: z.array(z.number().int().min(0)).max(16).optional().describe("Chop points in frames (replaces all 16)"),
  });

  server.registerTool("load_sample", {
    title: "Put a sound on a pad",
    description:
      "Put a sound on a pad, replacing what's there: a local audio file, a synth spec, or a file through ffmpeg filters. Can set a name and pad settings at the same time. Undoable.",
    inputSchema: z.object({
      pad: PadLabel,
      project: Project,
      file: z.string().optional().describe("Local audio file"),
      synth: Synth.optional(),
      filters: z.string().max(2000).optional().describe("ffmpeg -af filter chain applied first"),
      name: z.string().max(23).optional().describe("Pad/sample name (default from the file name)"),
      bpm: z.number().min(40).max(200).optional().describe("The sample's tempo, if it's a loop"),
      settings: PadSettings.optional(),
    }),
    annotations: W,
  }, guarded(session, async (a) => {
    const proj = await currentProject(a.project);
    const { pcm, source } = sourceAudio(a);
    if (pcmFrames(pcm) < 480) throw new Error("that sound is under 10 ms; the unit rejects very short samples");
    const name = a.name ?? (a.file ? basename(a.file).replace(/\.[^.]+$/, "") : "SYNTH");
    const r = await session.loadSample(proj, padIndex(a.pad), pcm, { name: name.slice(0, 23), bpm: a.bpm, edit: a.settings as PadEdit | undefined, source });
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  const AUDIO_EXT = /\.(wav|wave|aif|aiff|flac|mp3|ogg|m4a|aac|opus)$/i;

  // Settings that make sense for every pad in a kit: not a name, and not points in frames (files differ in length).
  const KitSettings = PadSettings.omit({ name: true, start: true, end: true, loopTop: true, chops: true }).strict();

  server.registerTool("load_kit", {
    title: "Put several sounds on pads",
    description:
      "Load several sounds onto pads as one change (one undo puts them all back): a list of pads, or every audio file in a local folder (sorted by name) onto pads from startPad on. Fine-tune pads afterwards with set_pad.",
    inputSchema: z.object({
      project: Project,
      pads: z.array(z.object({
        pad: PadLabel,
        file: z.string().optional(),
        synth: Synth.optional(),
        name: z.string().max(23).optional(),
        bpm: z.number().min(40).max(200).optional(),
      })).max(160).optional(),
      folder: z.string().optional().describe("Or: a local folder of audio files"),
      startPad: PadLabel.optional().describe("With folder: the first pad, default A1"),
      settings: KitSettings.optional().describe("Settings for every pad"),
    }),
    annotations: W,
  }, guarded(session, async (a) => {
    const proj = await currentProject(a.project);
    type Item = { pad: string; file?: string; synth?: SynthSpec; name?: string; bpm?: number };
    let list: Item[];
    if (a.pads?.length) list = a.pads as Item[];
    else if (a.folder) {
      if (!existsSync(a.folder)) return fail(`no such folder: ${a.folder}`);
      const files = readdirSync(a.folder).filter((f) => AUDIO_EXT.test(f)).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
      if (!files.length) return fail(`no audio files in ${a.folder}`);
      const first = parsePadLabel(a.startPad ?? "A1");
      if (first + files.length > 160) return fail(`${files.length} files from ${padLabel(first)} would run past J16`);
      list = files.map((f, i) => ({ pad: padLabel(first + i), file: join(a.folder!, f) }));
    } else return fail("give pads or folder");
    // Check pads before decoding any audio.
    const seen = new Set<number>();
    for (const it of list) {
      const i = padIndex(it.pad);
      if (seen.has(i)) return fail(`pad ${padLabel(i)} is listed twice`);
      seen.add(i);
    }
    const items = list.map((it) => {
      const { pcm, source } = sourceAudio(it);
      if (pcmFrames(pcm) < 480) throw new Error(`${it.pad.toUpperCase()}: that sound is under 10 ms; the unit rejects very short samples`);
      const name = it.name ?? (it.file ? basename(it.file).replace(/\.[^.]+$/, "") : "SYNTH");
      return { pad: padIndex(it.pad), pcm, name: name.slice(0, 23), bpm: it.bpm, edit: a.settings as PadEdit | undefined, source };
    });
    const r = await session.loadSamples(proj, items);
    return ok({ project: proj, loaded: r.pads.map((p) => ({ pad: p.pad, name: (p.settings as { name?: string }).name, seconds: p.seconds })), ...changed(r) });
  }));

  // Samples come over serial at ~90 KB/s, so a 2 MB loop takes ~20 s. Keep the last few, checked
  // against the file's size and its first 64 KB (a hand edit on the unit changes one or the other).
  const audioCache = new Map<string, { size: number; head: number | bigint; pcm: Pcm }>();
  const HEAD = 1 << 16;
  /** Drop cached audio when a change touched files on the unit (pad settings alone don't). */
  function forgetAudio(keys: string[]) { if (keys.some((k) => k.startsWith("files/"))) audioCache.clear(); }

  /** A pad's audio, read from the unit. */
  const padAudio = async (proj: number, pad: string): Promise<Pcm> => {
    await session.ensure();
    const c = session.requireClient();
    const path = smpPath(proj, padIndex(pad));
    const st = await c.stat(path);
    if (!st) throw new Error(`pad ${pad.toUpperCase()} in project ${proj} has no sample`);
    if (st.size <= HEAD * 2) return smpToPcm(await c.readFile(path, 1 << 30));
    const head = Bun.hash((await c.readHead(path, HEAD)) ?? new Uint8Array());
    const hit = audioCache.get(path);
    if (hit && hit.size === st.size && hit.head === head) {
      audioCache.delete(path);
      audioCache.set(path, hit);
      return hit.pcm;
    }
    const pcm = smpToPcm(await c.readFile(path, 1 << 30));
    audioCache.set(path, { size: st.size, head, pcm });
    while (audioCache.size > 4) audioCache.delete(audioCache.keys().next().value!);
    return pcm;
  };

  server.registerTool("export_sample", {
    title: "Copy a pad's sound to the computer",
    description: "Copy a pad's sound to the computer as a WAV.",
    inputSchema: z.object({ pad: PadLabel, project: Project, name: z.string().max(64).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ pad, project, name }) => {
    const proj = await currentProject(project);
    const pcm = await padAudio(proj, pad);
    const out = join(soundsDir(), `${safeName(name ?? `P${proj}-${pad.toUpperCase()}-${session.padName(padIndex(pad)) || "pad"}`)}.wav`);
    writeFileSync(out, encodeWav(pcm));
    return ok({ path: out, ...describePcm(pcm) });
  }));

  server.registerTool("analyze_sample", {
    title: "Measure a sample",
    description:
      "Measure a pad's sample (or a local audio file): length, peak and RMS level, silence at the ends, transients (in frames and ms), and a tempo guess for loops. Reads only.",
    inputSchema: z.object({ pad: PadLabel.optional(), project: Project, file: z.string().optional().describe("Or: a local audio file") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ pad, project, file }) => {
    if (!pad && !file) return fail("give pad or file");
    const pcm = pad ? await padAudio(await currentProject(project), pad) : sourceAudio({ file }).pcm;
    return ok(analyzeSample(pcm));
  }));

  server.registerTool("chop_pad", {
    title: "Chop a pad's sample",
    description:
      "Set a pad's chop points: equal slices, or each cut snapped to the loudest transient near its even division. Works between the pad's start and end points. Undoable.",
    inputSchema: z.object({
      pad: PadLabel,
      slices: z.number().int().min(2).max(16).describe("How many slices"),
      mode: z.enum(["transients", "equal"]).optional().describe("Default transients"),
      project: Project,
    }),
    annotations: W,
  }, guarded(session, async ({ pad, slices, mode, project }) => {
    const proj = await currentProject(project);
    const settings = (await session.readPad(proj, padIndex(pad))) as { empty?: boolean; start?: number; end?: number };
    if (settings.empty) return fail(`pad ${pad.toUpperCase()} is empty`);
    const pcm = await padAudio(proj, pad);
    const start = settings.start ?? 0;
    const end = settings.end || pcmFrames(pcm);
    if (end - start < slices * 480) return fail(`the pad plays only ${end - start} frames; that's too short for ${slices} slices`);
    const how = mode ?? "transients";
    const chop = how === "equal" ? { points: equalChops(start, end, slices), filled: 0 } : transientChops(detectOnsets(pcm), start, end, slices);
    const r = await session.editPad(proj, padIndex(pad), { chops: chop.points });
    return ok({
      pad: pad.toUpperCase(),
      project: proj,
      mode: how,
      chops: chop.points,
      seconds: chop.points.map((f) => Math.round((f / 48000) * 1000) / 1000),
      ...(chop.filled ? { note: `${chop.filled} of ${slices - 1} cuts had no transient nearby and sit on even divisions` } : {}),
      ...changed(r),
    });
  }));

  // ---------------------------------------------------------------- pads

  server.registerTool("read_pad", {
    title: "Read a pad's settings",
    description: "All of one pad's settings, in the names set_pad takes.",
    inputSchema: z.object({ pad: PadLabel, project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ pad, project }) => ok(await session.readPad(await currentProject(project), padIndex(pad)))));

  server.registerTool("set_pad", {
    title: "Change a pad's settings",
    description: "Change any of a pad's settings (only the ones you give). read_pad shows them all. Undoable.",
    inputSchema: z.object({ pad: PadLabel, project: Project, settings: PadSettings }),
    annotations: W,
  }, guarded(session, async ({ pad, project, settings }) => {
    const r = await session.editPad(await currentProject(project), padIndex(pad), settings as PadEdit);
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("pad_action", {
    title: "Truncate, normalize, emphasis or clear a pad",
    description: "Truncate (cut to start/end points), normalize, emphasis, or delete (clear the pad). Undoable.",
    inputSchema: z.object({ pad: PadLabel, action: z.enum(["truncate", "normalize", "emphasis", "delete"]), project: Project }),
    annotations: W,
  }, guarded(session, async ({ pad, action, project }) => {
    const r = await session.padOperation(await currentProject(project), padIndex(pad), action);
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("move_pad", {
    title: "Move or swap pads",
    description: "Swap two pads (exchange), or move one onto another (overwrite: replaces the destination, empties the source). Undoable.",
    inputSchema: z.object({ from: PadLabel, to: PadLabel, mode: z.enum(["overwrite", "exchange"]).optional().describe("Default exchange"), project: Project }),
    annotations: W,
  }, guarded(session, async ({ from, to, mode, project }) => {
    const r = await session.movePad(await currentProject(project), padIndex(from), padIndex(to), mode ?? "exchange");
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("preview_pad", {
    title: "Preview a pad over USB serial",
    description: "Play a pad for a moment over the serial link. Works without MIDI.",
    inputSchema: z.object({ pad: PadLabel, ms: z.number().int().min(50).max(10000).optional().describe("How long to hold it, default 800") }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(session, async ({ pad, ms }) => {
    await session.ensure();
    await session.requireClient().preview(padIndex(pad), ms ?? 800);
    return ok({ previewed: pad.toUpperCase() });
  }));

  // ---------------------------------------------------------------- project + effects

  server.registerTool("set_project", {
    title: "Change project settings",
    description: "Change tempo, tempo select, per-bank tempo/volume/protect, or the project name. Undoable.",
    inputSchema: z.object({
      project: Project,
      tempo: z.number().min(40).max(200).optional(),
      tempoSelect: z.enum(["project", "bank"]).optional(),
      banks: z.array(z.object({
        bank: z.enum(BANKS.split("") as [string, ...string[]]),
        tempo: z.number().min(40).max(200).optional(),
        volume: z.number().int().min(0).max(127).optional(),
        protect: z.boolean().optional(),
      })).max(10).optional(),
      name: z.string().max(32).optional(),
    }),
    annotations: W,
  }, guarded(session, async ({ project, ...edit }) => {
    const r = await session.editProject(await currentProject(project), edit);
    return ok({ settings: r.settings, ...changed(r) });
  }));

  const FxTargetEnum = z.enum(Object.keys(FX_TARGETS) as [FxTarget, ...FxTarget[]]);
  /** An effect state with names: what's on, and what CTRL 1-3 do on it. */
  const describeFx = (target: FxTarget, st: { effect?: number; on?: boolean; ctrl?: Record<string, number> }) => {
    const name = st.effect === undefined ? undefined : effectName(target, st.effect);
    const knobs = ctrlNames(name);
    return {
      ...(st.effect !== undefined ? { effect: name ?? st.effect, effectNumber: st.effect } : {}),
      ...(st.on !== undefined ? { on: st.on } : {}),
      ...(st.ctrl ? { ctrl: Object.fromEntries(Object.entries(st.ctrl).map(([k, v]) => [knobs?.[Number(k) - 1] ? `${k} ${knobs[Number(k) - 1]}` : k, v])) } : {}),
    };
  };

  server.registerTool("list_effects", {
    title: "List effects",
    description: "The effects each target (bus1-4, input) can run, by name and number, with what CTRL 1-3 do on each.",
    inputSchema: z.object({ target: FxTargetEnum.optional().describe("Default: all targets") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, ({ target }) => {
    const groups: Array<[string, FxTarget]> = target ? [[target, target]] : [["bus1, bus2", "bus1"], ["bus3, bus4", "bus3"], ["input", "input"]];
    const lines = groups.flatMap(([label, t]) => [
      `${label}:`,
      ...EFFECTS[t].map((n, i) => `  ${i} ${n}${ctrlNames(n) ? ` (CTRL 1-3: ${ctrlNames(n)!.join(", ")})` : ""}`),
    ]);
    const known = (target ? [target] : (Object.keys(FX_TARGETS) as FxTarget[])).filter((t) => session.fx[t]).map((t) => ({ target: t, ...describeFx(t, session.fx[t]!) }));
    return ok(lines.join("\n") + "\n\nOn bus1/bus2, Direct FX1-5 are the effects assigned to the unit's five effect buttons. CTRL 4-6 have no published names.",
      ...(known.length ? [`Set through this server so far: ${json(known)}`] : []));
  }));

  server.registerTool("set_effect", {
    title: "Control an effect",
    description:
      "Set an effect on bus1-4 or input: which effect (by name, e.g. \"SX Reverb\", or number), on/off, and CTRL 1-6 (0-127). See list_effects. Undo restores only values set through this server.",
    inputSchema: z.object({
      target: FxTargetEnum,
      // Name or number in one string field: a union would put anyOf in the schema, which some providers reject.
      effect: z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string().max(32)).optional().describe('Effect name or number, e.g. "Reverb", "Lo-fi", "off" or 22'),
      on: z.boolean().optional().describe("Effect switch"),
      // Explicit keys rather than a record: some model providers reject propertyNames in tool schemas.
      ctrl: z.object(Object.fromEntries(["1", "2", "3", "4", "5", "6"].map((k) => [k, z.number().int().min(0).max(127).optional()]))).optional().describe('CTRL 1-6, e.g. {"1": 100, "3": 20}'),
    }),
    annotations: W,
  }, guarded(session, async ({ target, effect, on, ctrl }) => {
    const number = effect === undefined ? undefined : effectNumber(target, effect);
    const r = await session.setEffect(target, { effect: number, on, ctrl: ctrl as Record<string, number> | undefined });
    return ok({ target, midiChannel: r.midiChannel, now: describeFx(target, r.known), ...changed(r) });
  }));

  // ---------------------------------------------------------------- files

  server.registerTool("write_file", {
    title: "Write any file on the unit",
    description:
      "Write any file on the unit (ROLAND/SP-404MKII/...) or SD card (SD:...) from a local file, text or base64. Firmware files are refused. Undoable.",
    inputSchema: z.object({
      path: z.string().min(1).describe("e.g. ROLAND/SP-404MKII/PROJECT_01/PICTURE/screen_saver_1.bmp or SD:IMPORT/loop.wav"),
      fromFile: z.string().optional().describe("Local file to copy"),
      text: z.string().optional(),
      base64: z.string().optional(),
    }),
    annotations: W,
  }, guarded(session, async ({ path, fromFile, text, base64 }) => {
    const data = fromFile ? new Uint8Array(readFileSync(fromFile)) : text !== undefined ? new TextEncoder().encode(text) : base64 !== undefined ? new Uint8Array(Buffer.from(base64, "base64")) : null;
    if (!data) return fail("give fromFile, text or base64");
    const r = await session.writeFile(path, data);
    return ok({ wrote: r.path, bytes: r.bytes, ...changed(r), ...(r.warnings.length ? { warnings: r.warnings } : {}) });
  }));

  server.registerTool("delete_file", {
    title: "Delete a file on the unit",
    description: "Delete a file on the unit or SD card. Firmware files are refused. Undoable.",
    inputSchema: z.object({ path: z.string().min(1) }),
    annotations: W,
  }, guarded(session, async ({ path }) => {
    const r = await session.deleteFile(path);
    return ok({ deleted: r.path, ...changed(r) });
  }));

  server.registerTool("read_file", {
    title: "Download a file from the unit",
    description: "Copy a file from the unit to the computer. Small text files are also shown.",
    inputSchema: z.object({ path: z.string().min(1), saveAs: z.string().optional().describe("Local path (default the sounds/downloads folder)") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, async ({ path, saveAs }) => {
    await session.ensure();
    const data = await session.requireClient().readFile(path, 1 << 30);
    const out = saveAs ?? join(soundsDir(), "..", "downloads", basename(path.replace(/^SD:/, "")));
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, data);
    const textual = data.length < 16384 && !data.some((b) => b === 0);
    return ok({ path: out, bytes: data.length }, ...(textual ? [new TextDecoder().decode(data)] : []));
  }));

  server.registerTool("import_audio", {
    title: "Send audio to the unit's IMPORT folder",
    description: "Copy a local audio file to SD:IMPORT for loading by hand on the unit. To put it on a pad directly, use load_sample. Undoable.",
    inputSchema: z.object({ path: z.string().describe("Local file path"), name: z.string().max(64).optional().describe("File name on the card") }),
    annotations: W,
  }, guarded(session, async ({ path, name }) => {
    const r = await session.importAudio(path, name);
    return ok({ wrote: r.wrote, ...changed(r) });
  }));

  // ---------------------------------------------------------------- version control

  server.registerTool("undo", {
    title: "Undo changes",
    description: "Undo the last change(s) made through this server. Hand edits made since are saved first.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional().describe("How many changes, default 1") }),
    annotations: W,
  }, guarded(session, async ({ steps }) => {
    audioCache.clear();
    const r = await session.undo(steps ?? 1);
    if (!r.length) return ok("nothing to undo");
    return ok({ undone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...session.history.stacks(0) });
  }));

  server.registerTool("redo", {
    title: "Redo changes",
    description: "Redo undone change(s). A new change clears the redo stack.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional() }),
    annotations: W,
  }, guarded(session, async ({ steps }) => {
    audioCache.clear();
    const r = await session.redo(steps ?? 1);
    if (!r.length) return ok("nothing to redo");
    return ok({ redone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...session.history.stacks(0) });
  }));

  server.registerTool("changes", {
    title: "Change history",
    description: "List changes you can undo and redo. Pass id to see what one change did.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional(), id: z.number().int().min(1).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(session, ({ limit, id }) => {
    if (id) return ok(session.history.diff(id) || "(no differences)");
    return ok({ ...session.history.stacks(limit ?? 20), repo: session.history.dir }, session.history.log(limit ?? 10));
  }));

  // ---------------------------------------------------------------- context

  server.registerResource("guide", "sp404://guide", {
    title: "SP-404MKII live connection guide",
    description: "Pads, events, MIDI mapping, how changes work, DOOM OS notes and limits.",
    mimeType: "text/markdown",
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: guide(session.firmware) }] }));

  // Starting points, not modes: each is just a first message. The focus goes on its own last line,
  // so the text reads the same whether a client fills it in, leaves it out, or (OpenCode) passes "$1".
  const starter = (name: string, title: string, text: string) =>
    server.registerPrompt(name, {
      title,
      description: `${title}, live on the connected SP-404MKII`,
      argsSchema: z.object({ focus: z.string().optional().describe("Anything specific") }),
    }, ({ focus }) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: focus?.trim() ? `${text}\n\nFocus: ${focus.trim()}` : text } }] }));

  starter("jam", "Jam with me", "Let's jam on my SP-404MKII. Check status and the project's pads, then listen to what I play (events with waitMs) and answer musically with trigger_pads or play_pattern.");
  starter("coach", "Coach my playing", "Watch me play my SP-404MKII and coach me in real time: long-poll events, use analyze_playing (listenSeconds lets a few bars go by first), and give one short, concrete note at a time.");
  starter("practice", "Practice drill", "Give me a practice drill on my SP-404MKII. Pick or write a short pattern that suits my pads and level, and play it for me with play_pattern. Then count me in and let me play it to a click (play_pattern with clickPad, countIn and muted) while you listen and score it (compare_playing with listenSeconds). Tell me the one thing to fix, and go again.");
  starter("teach", "Teach me something", "Teach me a technique on my SP-404MKII (the focus below, if there is one). Demonstrate it on the unit with trigger_pads or play_pattern, then have me try it and check what I played with events and analyze_playing.");
  starter("produce", "Produce with me", "Help me build a track on my SP-404MKII. Look at the project (pads, patterns, settings), make or load sounds onto pads, shape them with set_pad, chop_pad and effects, write patterns and chains, and audition as we go. Everything can be undone, so try things.");

  return server;
}
