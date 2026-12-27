/**
 * The MCP server: exposes a LiveSession to whatever agent connects (Claude Code, or any MCP
 * client). Tools are primitives (see, measure, play, read, change, undo); the agent decides
 * what to do with them. Every change to the unit is versioned; only firmware is off limits.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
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
import { decodeAudio, encodeWav, ffmpegToWav, frames as pcmFrames, parseWav, peakDb, smpToPcm, type Pcm } from "../audio/pcm";
import { renderSynth, type SynthSpec } from "../audio/synth";
import { BUS_FX, CHROMATIC, GROOVES, HUMANIZE, PAD_PARAMS, PLAY_MODES, type PadEdit } from "../formats/padblock";
import { BANKS } from "../formats/pads";
import { FX_TARGETS, type FxTarget } from "../history/unit";
import { smpPath } from "../history/keys";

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
    description: "What's connected (serial, MIDI, simulated?), firmware mode, the unit's current project/bank/pad, project tempo, the change history (undo/redo depth), what's playing, and the current event cursor.",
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
    description: "A project's name, settings (tempo, tempo select, per-bank tempo/volume/protect), named pads (sample names) and the pattern slots it has, plus any non-stock data (DOOM OS). Use read_pad for one pad's full settings.",
    inputSchema: z.object({ project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ project }) => {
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
    description: "Pull a whole project off the unit (read-only) into the local snapshot store (a separate git repo), with patterns rendered as step grids, and commit. A full backup; individual changes are already versioned by the change history (see changes/undo).",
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

  // ---------------------------------------------------------------- change the unit (all versioned: undo/redo)

  const changed = (r: { change: { id: number; commit: string; drift: string[] } }) => ({
    change: `#${r.change.id} (commit ${r.change.commit}; undo with undo)`,
    ...(r.change.drift.length ? { changedOnUnitBefore: r.change.drift } : {}),
  });
  const W = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;
  const padIndex = (label: string) => parsePadLabel(label);

  server.registerTool("write_pattern", {
    title: "Write a pattern to the unit",
    description: "Write step notes into a pattern slot (overwrites it). Writing into the current project briefly switches projects so the unit reloads it (playback stops for a moment). Versioned: undo puts the old pattern back.",
    inputSchema: z.object({ slot: PadLabel.describe("Pattern slot A1..J16"), notes: z.array(StepNote), bars: Bars, project: Project }),
    annotations: W,
  }, guarded(async ({ slot, notes: ns, bars, project }) => {
    await session.ensure();
    const { pattern, dropped } = stepsToPattern(ns, bars);
    const proj = await currentProject(project);
    const r = await session.writePattern(proj, parsePadLabel(slot), pattern);
    return ok({ wrote: r.path, project: proj, slot: slot.toUpperCase(), droppedNotes: dropped, ...changed(r), ...(r.notes.length ? { notes: r.notes } : {}) }, renderGrid(pattern, names()));
  }));

  server.registerTool("delete_pattern", {
    title: "Delete a pattern",
    description: "Remove a pattern slot from a project. Versioned.",
    inputSchema: z.object({ slot: PadLabel, project: Project }),
    annotations: W,
  }, guarded(async ({ slot, project }) => {
    const proj = await currentProject(project);
    const r = await session.deletePattern(proj, parsePadLabel(slot));
    return ok({ deleted: r.path, ...changed(r) });
  }));

  server.registerTool("write_chain", {
    title: "Write a pattern chain",
    description: "Write one of a project's 16 pattern chains: an ordered list of pattern slots and a repeat mode. Versioned.",
    inputSchema: z.object({
      chain: z.number().int().min(1).max(16).describe("Chain 1-16"),
      patterns: z.array(PadLabel).max(160).describe("Pattern slots in play order"),
      repeat: z.string().max(16).optional().describe('Repeat mode as the unit names it, e.g. "All" or "Off" (default "All")'),
      project: Project,
    }),
    annotations: W,
  }, guarded(async ({ chain, patterns, repeat, project }) => {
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
      "Create a WAV on the computer: synthesise one (synth), or process a local audio file with an ffmpeg filter chain (file + filters, e.g. \"atrim=0:1.5,afade=t=out:st=1.2:d=0.3,loudnorm\"). " +
      "Returns the local path; put it on a pad with load_sample. Nothing changes on the unit. (Filters need ffmpeg: pacman -S ffmpeg.)",
    inputSchema: z.object({
      name: z.string().min(1).max(64).describe("File name (no extension)"),
      synth: Synth.optional(),
      file: z.string().optional().describe("Local audio file to process"),
      filters: z.string().max(2000).optional().describe("ffmpeg -af filter chain"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async (a) => {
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
    muteGroup: z.number().int().min(0).max(10).optional(),
    padLink: z.number().int().min(0).max(10).optional(),
    busFx: z.enum(BUS_FX).optional().describe("Which bus effect the pad goes through"),
    roll: z.number().int().min(0).max(10).optional(),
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
      "Load audio onto a pad, replacing what's there: a local file (wav/aif/flac/mp3/anything ffmpeg reads; converted to 48 kHz 16-bit), a synth spec, or a file run through ffmpeg filters. " +
      "Optionally name it and apply pad settings in the same step. A replaced pad keeps its settings. Works on the given project (switching to it and back if needed). Versioned: undo restores the old sample and settings.",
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
  }, guarded(async (a) => {
    const proj = await currentProject(a.project);
    const { pcm, source } = sourceAudio(a);
    if (pcmFrames(pcm) < 480) throw new Error("that sound is under 10 ms; the unit rejects very short samples");
    const name = a.name ?? (a.file ? basename(a.file).replace(/\.[^.]+$/, "") : "SYNTH");
    const r = await session.loadSample(proj, padIndex(a.pad), pcm, { name: name.slice(0, 23), bpm: a.bpm, edit: a.settings as PadEdit | undefined, source });
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("export_sample", {
    title: "Copy a pad's sound to the computer",
    description: "Download a pad's sample from the unit as a local WAV, to process it (make_sound with filters) and load it back, or to use elsewhere. Nothing changes on the unit.",
    inputSchema: z.object({ pad: PadLabel, project: Project, name: z.string().max(64).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ pad, project, name }) => {
    await session.ensure();
    const proj = await currentProject(project);
    const c = session.requireClient();
    const path = smpPath(proj, padIndex(pad));
    if (!(await c.stat(path))) return fail(`pad ${pad.toUpperCase()} in project ${proj} has no sample`);
    const pcm = smpToPcm(await c.readFile(path, 1 << 30));
    const out = join(soundsDir(), `${safeName(name ?? `P${proj}-${pad.toUpperCase()}-${session.padName(padIndex(pad)) || "pad"}`)}.wav`);
    writeFileSync(out, encodeWav(pcm));
    return ok({ path: out, ...describePcm(pcm) });
  }));

  // ---------------------------------------------------------------- pads

  server.registerTool("read_pad", {
    title: "Read a pad's settings",
    description: "Everything about one pad: name, length, start/end/loop points and chops (frames), level, gate/loop/one-shot, pitch, vinyl, BPM and sync, time stretch, pan, mute group, pad link, bus FX, roll, envelope, groove, rate, humanize.",
    inputSchema: z.object({ pad: PadLabel, project: Project }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ pad, project }) => ok(await session.readPad(await currentProject(project), padIndex(pad)))));

  server.registerTool("set_pad", {
    title: "Change a pad's settings",
    description: `Change any pad settings in one go (only the ones you give). Ranges: ${Object.entries(PAD_PARAMS).map(([k, p]) => `${k} ${p.doc}`).join("; ")}. Versioned.`,
    inputSchema: z.object({ pad: PadLabel, project: Project, settings: PadSettings }),
    annotations: W,
  }, guarded(async ({ pad, project, settings }) => {
    const r = await session.editPad(await currentProject(project), padIndex(pad), settings as PadEdit);
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("pad_action", {
    title: "Truncate, normalize, emphasis or clear a pad",
    description: "Sample edits the unit does itself: truncate (cut the sample to its start/end points), normalize, emphasis, or delete (clear the pad). Versioned: undo restores the original audio and settings.",
    inputSchema: z.object({ pad: PadLabel, action: z.enum(["truncate", "normalize", "emphasis", "delete"]), project: Project }),
    annotations: W,
  }, guarded(async ({ pad, action, project }) => {
    const r = await session.padOperation(await currentProject(project), padIndex(pad), action);
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("move_pad", {
    title: "Move or swap pads",
    description: "Move a pad's sample and settings onto another pad (overwrite: the destination is replaced and the source emptied) or swap two pads (exchange). Versioned.",
    inputSchema: z.object({ from: PadLabel, to: PadLabel, mode: z.enum(["overwrite", "exchange"]).optional().describe("Default exchange"), project: Project }),
    annotations: W,
  }, guarded(async ({ from, to, mode, project }) => {
    const r = await session.movePad(await currentProject(project), padIndex(from), padIndex(to), mode ?? "exchange");
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  server.registerTool("preview_pad", {
    title: "Preview a pad over USB serial",
    description: "Play a pad for a moment through the serial link (works without USB MIDI). Nothing changes.",
    inputSchema: z.object({ pad: PadLabel, ms: z.number().int().min(50).max(10000).optional().describe("How long to hold it, default 800") }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guarded(async ({ pad, ms }) => {
    await session.ensure();
    await session.requireClient().preview(padIndex(pad), ms ?? 800);
    return ok({ previewed: pad.toUpperCase() });
  }));

  // ---------------------------------------------------------------- project + effects

  server.registerTool("set_project", {
    title: "Change project settings",
    description: "Project tempo, tempo select (project or per-bank tempo), per-bank tempo/volume/protect, and the project name (the unit can only rename the current project; this switches to it and back). Versioned.",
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
  }, guarded(async ({ project, ...edit }) => {
    const r = await session.editProject(await currentProject(project), edit);
    return ok({ settings: r.settings, ...changed(r) });
  }));

  server.registerTool("set_effect", {
    title: "Control an effect",
    description:
      "Change an effect over USB MIDI: pick the effect number (the unit's effect list, see the SP-404MKII manual), switch it on/off, and set its controls CTRL 1-6 (0-127). " +
      "Targets: bus1-bus4 (MIDI channels 1-4) and input (channel 5), per the unit's MIDI implementation. Versioned with the values you set; the unit can't report effect state, so undo can only restore values that were set through this server.",
    inputSchema: z.object({
      target: z.enum(Object.keys(FX_TARGETS) as [FxTarget, ...FxTarget[]]),
      effect: z.number().int().min(0).max(127).optional().describe("Effect number (CC 83)"),
      on: z.boolean().optional().describe("Effect switch (CC 19)"),
      ctrl: z.partialRecord(z.enum(["1", "2", "3", "4", "5", "6"]), z.number().int().min(0).max(127)).optional().describe('Controls, e.g. {"1": 100, "3": 20}'),
    }),
    annotations: W,
  }, guarded(async ({ target, effect, on, ctrl }) => {
    const r = await session.setEffect(target, { effect, on, ctrl: ctrl as Record<string, number> | undefined });
    { const { change: _c, ...rest } = r; return ok({ ...rest, ...changed(r) }); }
  }));

  // ---------------------------------------------------------------- files

  server.registerTool("write_file", {
    title: "Write any file on the unit",
    description:
      "Write a file on the unit's storage (ROLAND/SP-404MKII/...) or SD card (SD:...), from a local file, text, or base64: PADCONF.BIN, pictures, backups, anything. " +
      "Writes into the current project's folder reload the project. Firmware and bootloader files are refused (brick risk). Versioned.",
    inputSchema: z.object({
      path: z.string().min(1).describe("e.g. ROLAND/SP-404MKII/PROJECT_01/PICTURE/screen_saver_1.bmp or SD:IMPORT/loop.wav"),
      fromFile: z.string().optional().describe("Local file to copy"),
      text: z.string().optional(),
      base64: z.string().optional(),
    }),
    annotations: W,
  }, guarded(async ({ path, fromFile, text, base64 }) => {
    const data = fromFile ? new Uint8Array(readFileSync(fromFile)) : text !== undefined ? new TextEncoder().encode(text) : base64 !== undefined ? new Uint8Array(Buffer.from(base64, "base64")) : null;
    if (!data) return fail("give fromFile, text or base64");
    const r = await session.writeFile(path, data);
    return ok({ wrote: r.path, bytes: r.bytes, ...changed(r), ...(r.warnings.length ? { warnings: r.warnings } : {}) });
  }));

  server.registerTool("delete_file", {
    title: "Delete a file on the unit",
    description: "Delete a file on the unit or SD card (firmware/bootloader files refused). Versioned: undo puts it back.",
    inputSchema: z.object({ path: z.string().min(1) }),
    annotations: W,
  }, guarded(async ({ path }) => {
    const r = await session.deleteFile(path);
    return ok({ deleted: r.path, ...changed(r) });
  }));

  server.registerTool("read_file", {
    title: "Download a file from the unit",
    description: "Copy a file from the unit or SD card to the computer (returns the local path; small text files are shown inline).",
    inputSchema: z.object({ path: z.string().min(1), saveAs: z.string().optional().describe("Local path (default the sounds/downloads folder)") }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(async ({ path, saveAs }) => {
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
    description: "Copy a local audio file to SD:IMPORT, where the unit's own IMPORT browser finds it (to load it on the unit by hand). To put a sound straight onto a pad, use load_sample. Versioned.",
    inputSchema: z.object({ path: z.string().describe("Local file path"), name: z.string().max(64).optional().describe("File name on the card") }),
    annotations: W,
  }, guarded(async ({ path, name }) => {
    const r = await session.importAudio(path, name);
    return ok({ wrote: r.wrote, ...changed(r) });
  }));

  // ---------------------------------------------------------------- version control

  server.registerTool("undo", {
    title: "Undo changes",
    description: "Undo the last change(s) made to the unit through this server: puts the previous samples, pad settings, patterns, project settings, files or effect values back. Anything changed on the unit by hand since is kept in the history first.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional().describe("How many changes, default 1") }),
    annotations: W,
  }, guarded(async ({ steps }) => {
    const r = await session.undo(steps ?? 1);
    if (!r.length) return ok("nothing to undo");
    return ok({ undone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...session.history.stacks(0) });
  }));

  server.registerTool("redo", {
    title: "Redo changes",
    description: "Redo change(s) that were undone. Making a new change clears the redo stack.",
    inputSchema: z.object({ steps: z.number().int().min(1).max(100).optional() }),
    annotations: W,
  }, guarded(async ({ steps }) => {
    const r = await session.redo(steps ?? 1);
    if (!r.length) return ok("nothing to redo");
    return ok({ redone: r.map((x) => ({ id: x.id, label: x.label, commit: x.commit, ...(x.warnings.length ? { warnings: x.warnings } : {}) })), ...session.history.stacks(0) });
  }));

  server.registerTool("changes", {
    title: "Change history",
    description: "The undo and redo stacks (newest first) and the git log of every change. Pass id to see what one change did (readable diffs for pads, project settings, chains).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional(), id: z.number().int().min(1).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guarded(({ limit, id }) => {
    if (id) return ok(session.history.diff(id) || "(no differences)");
    return ok({ ...session.history.stacks(limit ?? 20), repo: session.history.dir }, session.history.log(limit ?? 10));
  }));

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
  starter("produce", "Produce with me", (f) => `Help me build a track on my SP-404MKII. Look at the project (pads, patterns, settings), make or load sounds onto pads, shape them with set_pad and effects, write patterns and chains, and audition as we go. Everything is versioned, so try things and undo what doesn't work${f ? `. Idea: ${f}` : ""}.`);

  return server;
}
