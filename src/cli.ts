#!/usr/bin/env bun
/**
 * 404-agent: a live connection between your SP-404MKII and the agent you already use.
 * `404-agent mcp` serves it over MCP (stdio); the other commands are plumbing for humans.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import pkg from "../package.json" with { type: "json" };
import { identifyApp1 } from "./device/firmware";
import { WriteRefused, type FirmwareMode } from "./device/safety";
import { findSerialPorts } from "./device/transport";
import { HOME, dir, loadConfig, saveConfig, type Config } from "./config";
import { renderGrid } from "./formats/grid";
import { padLabel, parsePadLabel, patternFileName, projectDir } from "./formats/pads";
import { parsePattern } from "./formats/pattern";
import { snapshotProject } from "./projects/snapshot";
import { findSp404Midi, listRawMidi } from "./midi/io";
import type { MidiMapOptions, MidiMode } from "./midi/map";
import { audition } from "./midi/audition";
import { DeviceUnavailable, loadProject, openDevice, openMidiPort, type Device, type DeviceOptions } from "./live/device";
import { LiveSession } from "./live/session";
import { createServer } from "./mcp/server";

const HELP = `404-agent ${pkg.version}: connect the agent you already use (Claude Code, or any MCP client) live to a Roland SP-404MKII (stock 5.52 or DOOM OS)

Usage: 404-agent <command> [options]

Connect an agent
  mcp                        Serve the live connection over MCP on stdio. Add it to Claude Code with:
                               claude mcp add sp404 -- 404-agent mcp
                             (add --fake --fake-play to try it on the simulated unit)

Plumbing
  doctor [--hash-card]       Find the unit's USB serial + MIDI ports and show settings
  watch                      Print the live event stream (pads, MIDI, selection) to the terminal
  status                     Show current project / bank / pad from the unit
  ls [PATH]                  List a directory on the unit (SD: prefix for the SD card)
  show --pattern A1 [--project N] | show FILE.BIN
                             Print a pattern as a step grid
  snapshot [--project N] [--with-samples]
                             Pull a project into the local git store (read-only on the unit)
  history                    Show the snapshot store's git log
  changes                    Show the change history (undo/redo stacks and recent commits)
  undo [N] / redo [N]        Undo or redo the last N changes made to the unit (default 1)
  audition FILE.BIN [--bpm N] [--loops N]
                             Play a pattern file on the unit over USB MIDI
  config [set KEY VALUE]     Show or persist firmware|port|midi|midiMode (in ${HOME}/config.json)

Options
  --firmware stock|doomos|auto   What the unit runs (default auto; affects write safety)
  --port PATH                    Serial port (default: auto-detect Roland 0582:02E7)
  --midi PATH                    ALSA rawmidi device (default: auto-detect "SP-404MKII")
  --midi-mode A|B                The unit's MIDI Mode setting (default A)
  --fake                         Use a simulated unit (no hardware needed)
  --fake-play                    With --fake: simulate someone playing a beat

The connected agent has full control of the unit's content (samples, pads, patterns, project
settings, effects, files). Every change is committed to a git history (${HOME}/history, or
sim-history with --fake) and can be undone. Firmware and bootloader files are never written.
`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    version: { type: "boolean" },
    firmware: { type: "string" },
    port: { type: "string" },
    midi: { type: "string" },
    "midi-mode": { type: "string" },
    fake: { type: "boolean" },
    "fake-play": { type: "boolean" },
    bpm: { type: "string" },
    duration: { type: "string" },
    project: { type: "string" },
    pattern: { type: "string" },
    "with-samples": { type: "boolean" },
    loops: { type: "string" },
    "hash-card": { type: "boolean" },
  },
});

const config: Config = loadConfig();
const firmwareSetting = (flags.firmware ?? process.env.SP404_FIRMWARE ?? config.firmware ?? "auto") as FirmwareMode | "auto";
if (!["stock", "doomos", "auto", "unknown"].includes(firmwareSetting)) die("--firmware must be stock, doomos or auto");
const midiMode = (flags["midi-mode"] ?? config.midiMode ?? "A").toUpperCase();
if (midiMode !== "A" && midiMode !== "B") die("--midi-mode must be A or B");
const midiMap: MidiMapOptions = { mode: midiMode as MidiMode };

function die(msg: string): never {
  console.error(`404-agent: ${msg}`);
  process.exit(1);
}

const log = (m: string) => console.error(m);

const deviceOptions = (serial: DeviceOptions["serial"] = "required"): DeviceOptions => ({
  fake: !!flags.fake,
  firmware: firmwareSetting,
  port: flags.port ?? config.port,
  midi: flags.midi ?? config.midi,
  midiMap,
  serial,
  log,
});

async function withDevice<T>(fn: (d: Device) => Promise<T>, serial: DeviceOptions["serial"] = "required"): Promise<T> {
  const d = await openDevice(deviceOptions(serial));
  try {
    return await fn(d);
  } finally {
    await d.close();
  }
}

async function currentProject(d: Device): Promise<number> {
  if (flags.project) {
    const n = Number(flags.project);
    if (!Number.isInteger(n) || n < 1 || n > 16) die("--project must be 1-16");
    return n;
  }
  return (await d.client!.status()).project + 1;
}

function newSession(): LiveSession {
  return new LiveSession({ ...deviceOptions("optional"), patternsDir: () => dir("patterns"), historyDir: historyDir, fakePlay: !!flags["fake-play"] });
}

/** The simulated unit gets its own history so it never mixes with the real one. */
function historyDir(): string {
  return dir(flags.fake ? "sim-history" : "history");
}

// ---------------------------------------------------------------- commands

async function cmdMcp() {
  const session = newSession();
  await session.start();
  const server = createServer(session, { version: pkg.version, storeDir: () => dir("projects") });
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await session.close().catch(() => {});
    process.exit(0);
  };
  transport.onclose = () => void shutdown();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  await server.connect(transport);
  log(`404-agent MCP server ready (${flags.fake ? "simulated unit" : "hardware"}; full control, every change versioned in ${historyDir()})`);
}

async function cmdWatch() {
  const session = newSession();
  await session.start();
  const st = await session.status();
  console.log(`Watching: serial ${st.connection.serial ?? "none"}, MIDI ${st.connection.midi ?? "none"}, firmware ${st.firmware}. Ctrl-C to stop.`);
  if (!st.connection.midi) console.log("(No USB MIDI: pad hits come from the serial status poll, without velocity. Turn on PAD Note Out; see README.)");
  let cursor = session.events.cursor;
  const stopAt = flags.duration ? Date.now() + Number(flags.duration) * 1000 : Infinity;
  let running = true;
  process.on("SIGINT", () => { running = false; });
  while (running && Date.now() < stopAt) {
    const evs = await session.events.wait(cursor, Math.min(1000, Math.max(0, stopAt - Date.now())));
    for (const e of evs) {
      cursor = e.seq;
      const time = new Date(e.t).toISOString().slice(11, 23);
      const { seq: _s, t: _t, type, ...rest } = e;
      if (e.type === "pad") console.log(`${time}  pad ${e.pad.padEnd(3)} ${e.name.padEnd(14)} vel ${e.velocity ?? "-"}  (${e.source})`);
      else console.log(`${time}  ${type} ${JSON.stringify(rest)}`);
    }
  }
  await session.close();
  process.exit(0);
}

async function cmdDoctor() {
  console.log(`404-agent ${pkg.version}, home: ${HOME}`);
  console.log(`firmware setting: ${firmwareSetting}${firmwareSetting === "auto" ? " (set it: 404-agent config set firmware stock|doomos)" : ""}`);
  const ports = findSerialPorts();
  console.log(ports.length ? `serial: ${ports.map((p) => `${p.path} (${p.product || "Roland 0582:02E7"})`).join(", ")}` : "serial: none found (unit off, not plugged in, or connected through a hub?)");
  const midis = listRawMidi();
  const sp = findSp404Midi();
  console.log(midis.length ? `midi: ${midis.map((m) => `${m.path} [${m.name}]${m.path === sp?.path ? "  <- using" : ""}`).join("\n      ")}` : "midi: no ALSA rawmidi devices");
  if (!ports.length && !flags.fake) return;
  await withDevice(async (d) => {
    try {
      const st = await d.client!.status();
      console.log(`unit: project ${st.project + 1}, bank ${"ABCDEFGHIJ"[st.bank]}, pad ${st.pad + 1}${st.workingMode ? " (menu screen)" : ""}; firmware mode: ${d.firmware}`);
      const fw = await d.client!.stat("SD:SP404MKII_APP1.bin");
      if (fw && flags["hash-card"]) {
        console.log(`reading SD:SP404MKII_APP1.bin (${fw.size} bytes) to identify it; this takes a while over serial...`);
        const id = identifyApp1(await d.client!.readFile("SD:SP404MKII_APP1.bin", 4 << 20));
        console.log(`SD card APP1: ${id.name ?? "unrecognised"} (sha256 ${id.sha256}). This is what's on the card, not necessarily what's flashed.`);
      } else if (fw) {
        console.log(`note: the SD card holds SP404MKII_APP1.bin (${fw.size} bytes); --hash-card identifies it (stock 5.52 or DOOM OS 0.7.4).`);
      }
    } catch (e) {
      console.log(`unit: no answer (${(e as Error).message})`);
    }
  });
  console.log(`\nConnect Claude Code: claude mcp add sp404 -- 404-agent mcp${flags.fake ? " --fake --fake-play" : ""}`);
}

async function cmdStatus() {
  await withDevice(async (d) => {
    const st = await d.client!.status();
    const p = await loadProject(d.client!, st.project + 1, 0);
    const pad = st.bank * 16 + st.pad;
    const name = p.padNames[pad]?.trim();
    console.log(`project ${st.project + 1}${p.name ? ` "${p.name}"` : ""} at ${p.tempo} BPM; selected ${padLabel(pad)}${name ? ` (${name})` : ""}; ${st.position === null ? "nothing sounding" : `sounding at frame ${st.position}`}; firmware mode ${d.firmware}`);
  });
}

async function cmdLs(path = "ROLAND/SP-404MKII") {
  await withDevice(async (d) => {
    for (const e of await d.client!.listDir(path)) {
      const st = e.isDir ? null : await d.client!.stat(`${path}/${e.name}`);
      console.log(`${e.isDir ? "d" : "-"} ${String(st?.size ?? "").padStart(10)}  ${e.name}`);
    }
  });
}

async function cmdShow(file?: string) {
  if (file) {
    console.log(renderGrid(parsePattern(readFileSync(file))));
    return;
  }
  if (!flags.pattern) die("show needs FILE.BIN or --pattern A1");
  await withDevice(async (d) => {
    const project = await currentProject(d);
    const slot = parsePadLabel(flags.pattern!);
    const path = `${projectDir(project)}/PTN/${patternFileName(slot)}`;
    if (!(await d.client!.stat(path))) die(`project ${project} has no pattern ${padLabel(slot)}`);
    const p = await loadProject(d.client!, project, 0);
    console.log(`Project ${project}, pattern ${padLabel(slot)}:`);
    console.log(renderGrid(parsePattern(await d.client!.readFile(path)), Object.fromEntries(p.padNames.map((n, i) => [i, n]))));
  });
}

async function cmdSnapshot() {
  await withDevice(async (d) => {
    const project = await currentProject(d);
    const store = dir("projects");
    console.log(`Snapshotting project ${project} into ${store} (read-only on the unit)...`);
    const r = await snapshotProject(d.client!, project, store, { withSamples: !!flags["with-samples"], log: console.log });
    console.log(`${r.files} file(s) saved to ${r.dir}${r.commit ? `, commit ${r.commit}` : ", no changes since the last snapshot"}.`);
    if (r.unknown.length) console.log(`Non-stock entries kept as-is (DOOM OS data?): ${r.unknown.join(", ")}`);
    console.log(`See ${join(r.dir, "README.md")}; diff with: git -C ${store} log -p`);
  });
}

function cmdHistory() {
  const store = join(HOME, "projects");
  if (!existsSync(join(store, ".git"))) die("no snapshots yet; run `404-agent snapshot`");
  const r = Bun.spawnSync(["git", "-C", store, "log", "--stat", "--format=%h %ad %s", "--date=short"]);
  process.stdout.write(r.stdout);
}

async function cmdAudition(file?: string) {
  if (!file) die("audition needs a pattern file");
  await withDevice(async (d) => {
    const port = openMidiPort({ midi: flags.midi ?? config.midi, log }, d.fake);
    if (!port) die("no MIDI port for audition; is the unit connected? (404-agent doctor)");
    const bpm = Number(flags.bpm ?? 90), loops = Number(flags.loops ?? 2);
    console.log(`Playing ${file} on ${port.name} at ${bpm} BPM, ${loops} loop(s)...`);
    await audition(port, parsePattern(readFileSync(file)), bpm, loops, midiMap);
    await port.close();
  }, "off");
}

function cmdChanges() {
  const session = newSession();
  const st = session.history.stacks(20);
  console.log(`Undo stack (${st.undoDepth}, newest first):`);
  for (const e of st.undo) console.log(`  #${e.id}  ${e.at.slice(0, 19).replace("T", " ")}  ${e.label}`);
  console.log(`Redo stack (${st.redoDepth}):`);
  for (const e of st.redo) console.log(`  #${e.id}  ${e.label}`);
  console.log(`\nHistory repo: ${session.history.dir} (git log there for everything)`);
}

async function cmdUndoRedo(which: "undo" | "redo", n?: string) {
  const steps = n ? Number(n) : 1;
  if (!Number.isInteger(steps) || steps < 1 || steps > 100) die(`${which} takes a count 1-100`);
  const session = newSession();
  await session.start();
  try {
    const done = await session[which](steps);
    if (!done.length) console.log(`nothing to ${which}`);
    for (const d of done) {
      console.log(`${which === "undo" ? "undid" : "redid"} #${d.id}: ${d.label} (commit ${d.commit})`);
      for (const w of d.warnings) console.log(`  note: ${w}`);
    }
  } finally {
    await session.close();
  }
  process.exit(0);
}

function cmdConfig(args: string[]) {
  const [op, key, value] = args;
  if (op !== "set" || !key || value === undefined) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }
  const allowed: Record<string, (v: string) => boolean> = {
    firmware: (v) => ["stock", "doomos", "auto"].includes(v),
    port: () => true,
    midi: () => true,
    midiMode: (v) => v === "A" || v === "B",
  };
  if (!allowed[key]?.(value)) die(`can't set ${key}=${value}`);
  saveConfig({ ...config, [key]: value });
  console.log(`saved ${key}=${value}`);
}

const [cmd, ...rest] = positionals;
if (flags.version) {
  console.log(pkg.version);
  process.exit(0);
}
if (flags.help || !cmd || cmd === "help") {
  console.log(HELP);
  process.exit(0);
}

const removed: Record<string, string> = {
  coach: "The built-in coach is gone: connect your own agent with `404-agent mcp` and ask it to coach you (see README).",
  review: "The built-in review is gone: connect your own agent with `404-agent mcp` (see README).",
  generate: "Built-in generation is gone: connect your own agent with `404-agent mcp` and ask it for a pattern (see README).",
};

const commands: Record<string, () => Promise<void> | void> = {
  mcp: cmdMcp,
  watch: cmdWatch,
  doctor: cmdDoctor,
  status: cmdStatus,
  ls: () => cmdLs(rest[0]),
  show: () => cmdShow(rest[0]),
  snapshot: cmdSnapshot,
  history: cmdHistory,
  changes: cmdChanges,
  undo: () => cmdUndoRedo("undo", rest[0]),
  redo: () => cmdUndoRedo("redo", rest[0]),
  audition: () => cmdAudition(rest[0]),
  config: () => cmdConfig(rest),
};

if (removed[cmd]) die(removed[cmd]);
const run = commands[cmd];
if (!run) die(`unknown command "${cmd}"; try 404-agent help`);
try {
  await run();
} catch (e) {
  if (e instanceof WriteRefused || e instanceof DeviceUnavailable) die(e.message);
  die(e instanceof Error ? e.message : String(e));
}
