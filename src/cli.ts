#!/usr/bin/env bun
/**
 * 404-agent: a live connection between your SP-404MKII and the agent you already use.
 * `404-agent mcp` serves it over MCP (stdio); the other commands are plumbing for humans.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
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
import { localClient } from "./mcp/local";

const HELP = `404-agent ${pkg.version}: connect Claude Code (or any MCP client) to a Roland SP-404MKII

Usage: 404-agent <command> [options]

Start here
  doctor                 Find the unit and check access
  setup [claude|opencode|json]   Print the config that connects your agent
  mcp                    Run the MCP server (your agent starts it)

Scripts
  tools [NAME]           List the tools an agent gets, or show one tool's inputs
  call TOOL [JSON]       Run one tool, e.g. call set_pad '{"pad":"A1","settings":{"level":100}}'
                         (JSON from stdin with -; --json prints the raw result)

Undo
  changes                List changes you can undo
  undo [N] / redo [N]    Undo or redo the last N changes (default 1)

More
  watch                  Print pad hits as you play
  status                 Show the current project, bank and pad
  ls [PATH]              List files on the unit (SD: for the card)
  show --pattern A1      Print a pattern as a step grid (or: show FILE.BIN)
  snapshot               Back up the current project (--with-samples to include audio)
  history                List backups
  audition FILE.BIN      Play a pattern file on the unit (--bpm N, --loops N)
  config set KEY VALUE   Save firmware, port, midi or midiMode (no args: show settings)
  sim-reset              Start the simulated unit and its history over

Options
  --fake                 Use a simulated unit (add --fake-play for a simulated player)
  --firmware stock|doomos|auto   What the unit runs (default auto)
  --project N            Project 1-16 (default: the current one)
  --port PATH            Serial port (default: auto-detect)
  --midi PATH            ALSA raw MIDI device (default: auto-detect)
  --midi-mode A|B        The unit's MIDI Mode setting (default A)

Every change is saved to ${HOME}/history and can be undone. Firmware files are never written.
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
    json: { type: "boolean" },
    name: { type: "string" },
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

/** One simulated unit (and history) per firmware mode: a DOOM OS one carries DOOM OS data. */
function simName(base: string): string {
  return firmwareSetting === "doomos" ? `${base}-doomos` : base;
}

const deviceOptions = (serial: DeviceOptions["serial"] = "required"): DeviceOptions => ({
  fake: !!flags.fake,
  // The simulated unit is kept between runs, like its change history.
  fakeStateDir: flags.fake ? join(HOME, simName("sim-unit")) : undefined,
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
  return dir(flags.fake ? simName("sim-history") : "history");
}

// ---------------------------------------------------------------- commands

async function cmdMcp() {
  const session = newSession();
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
  // Answer the client's handshake first: some clients (OpenCode) give up on a server after 5 s,
  // and opening the serial link can take longer than that. Tool calls wait for the connection.
  void session.start().catch((e) => log(`(${(e as Error).message})`));
  log(`404-agent MCP server ready (${flags.fake ? "simulated unit" : "hardware"}). Changes are saved in ${historyDir()}.`);
}

async function cmdWatch() {
  const session = newSession();
  await session.start();
  const st = await session.status();
  console.log(`Watching: serial ${st.connection.serial ?? "none"}, MIDI ${st.connection.midi ?? "none"}, firmware ${st.firmware}. Ctrl-C to stop.`);
  if (!st.connection.midi) console.log("No USB MIDI, so pad hits have no velocity. Turn on PAD Note Out on the unit.");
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
  console.log(`firmware setting: ${firmwareSetting}${firmwareSetting === "auto" ? " (to set it: 404-agent config set firmware stock|doomos)" : ""}`);
  const ports = findSerialPorts();
  if (flags.fake) console.log("serial and midi: simulated unit");
  else console.log(ports.length ? `serial: ${ports.map((p) => `${p.path} (${p.product || "Roland 0582:02E7"})`).join(", ")}` : "serial: none found. Plug the unit in without a hub and power it on.");
  const midis = listRawMidi();
  const sp = findSp404Midi();
  if (!flags.fake) console.log(midis.length ? `midi: ${midis.map((m) => `${m.path} [${m.name}]${m.path === sp?.path ? "  <- using" : ""}`).join("\n      ")}` : "midi: none found. Check `amidi -l`.");
  if (!ports.length && !flags.fake) return;
  await withDevice(async (d) => {
    try {
      const st = await d.client!.status();
      console.log(`unit: project ${st.project + 1}, bank ${"ABCDEFGHIJ"[st.bank]}, pad ${st.pad + 1}${st.workingMode ? " (menu screen)" : ""}; firmware mode: ${d.firmware}`);
      const fw = await d.client!.stat("SD:SP404MKII_APP1.bin");
      if (fw && flags["hash-card"]) {
        console.log(`Reading SD:SP404MKII_APP1.bin to identify it (takes a while)...`);
        const id = identifyApp1(await d.client!.readFile("SD:SP404MKII_APP1.bin", 4 << 20));
        console.log(`SD card APP1: ${id.name ?? "unrecognised"} (sha256 ${id.sha256}). That's the file on the card, which may differ from what's installed.`);
      } else if (fw) {
        console.log(`The SD card has SP404MKII_APP1.bin. Run doctor --hash-card to identify it.`);
      }
    } catch (e) {
      console.log(`unit: no answer (${(e as Error).message})`);
    }
  });
  console.log(`\nConnect your agent: 404-agent setup claude${flags.fake ? " --fake --fake-play" : ""} (or setup opencode)`);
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
    console.log(`Backing up project ${project} to ${store}...`);
    const r = await snapshotProject(d.client!, project, store, { withSamples: !!flags["with-samples"], log: console.log });
    console.log(`${r.files} file(s) saved to ${r.dir}${r.commit ? `, commit ${r.commit}` : ", no changes since the last snapshot"}.`);
    if (r.unknown.length) console.log(`Kept as is (probably DOOM OS data): ${r.unknown.join(", ")}`);
    console.log(`Summary: ${join(r.dir, "README.md")}`);
  });
}

function cmdHistory() {
  const store = join(HOME, "projects");
  if (!existsSync(join(store, ".git"))) die("no backups yet. Run: 404-agent snapshot");
  const r = Bun.spawnSync(["git", "-C", store, "log", "--stat", "--format=%h %ad %s", "--date=short"]);
  process.stdout.write(r.stdout);
}

async function cmdAudition(file?: string) {
  if (!file) die("audition needs a pattern file");
  await withDevice(async (d) => {
    const port = openMidiPort({ midi: flags.midi ?? config.midi, log }, d.fake);
    if (!port) die("no MIDI port. Run: 404-agent doctor");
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
  console.log(`\nFull history: git -C ${session.history.dir} log`);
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

function cmdSimReset() {
  for (const d of ["sim-unit", "sim-history", "sim-unit-doomos", "sim-history-doomos"]) rmSync(join(HOME, d), { recursive: true, force: true });
  console.log("The simulated unit and its history start fresh next time.");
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
  if (!allowed[key]?.(value)) die(`can't set ${key}=${value}. Keys: firmware (stock|doomos|auto), port, midi, midiMode (A|B)`);
  saveConfig({ ...config, [key]: value });
  console.log(`saved ${key}=${value}`);
}


// ---------------------------------------------------------------- scripting and setup

/** An in-process MCP client on a fresh session: what `call` and `tools` run against. */
async function withTools<T>(fn: (c: Awaited<ReturnType<typeof localClient>>, session: LiveSession) => Promise<T>): Promise<T> {
  const session = newSession();
  const server = createServer(session, { version: pkg.version, storeDir: () => dir("projects") });
  void session.start().catch(() => {});
  const client = await localClient(server, pkg.version);
  try {
    return await fn(client, session);
  } finally {
    await client.close().catch(() => {});
    await session.close().catch(() => {});
  }
}

async function cmdTools(name?: string) {
  await withTools(async (c) => {
    const tools = await c.listTools();
    if (name) {
      const t = tools.find((x) => x.name === name);
      if (!t) die(`no tool "${name}". Run: 404-agent tools`);
      console.log(`${t.name}: ${t.description ?? ""}\n`);
      console.log(JSON.stringify(t.inputSchema.properties ?? {}, null, 2));
      return;
    }
    if (flags.json) return void console.log(JSON.stringify(tools, null, 2));
    const w = Math.max(...tools.map((t) => t.name.length));
    for (const t of tools) console.log(`${t.name.padEnd(w)}  ${t.title ?? ""}`);
    console.log(`\nInputs of one tool: 404-agent tools NAME. Run one: 404-agent call NAME '{...}'`);
  });
  process.exit(0);
}

async function cmdCall(name?: string, rawArgs?: string) {
  if (!name) die("call needs a tool name. Run: 404-agent tools");
  const text = rawArgs === "-" ? await Bun.stdin.text() : rawArgs ?? "{}";
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(text);
  } catch {
    die(`the arguments must be JSON, e.g. '{"pad":"A1"}'`);
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) die("the arguments must be a JSON object");
  // Progress (e.g. listenSeconds) goes to stderr on a terminal, so stdout stays clean for scripts.
  const onProgress = process.stderr.isTTY ? (m: string) => process.stderr.write(`\r${m}   `) : undefined;
  let shown = false;
  const r = await withTools(async (c, session) => {
    const res = await c.callTool(name, args, onProgress);
    if (onProgress) process.stderr.write("\r\x1b[K");
    // play_pattern plays in the background: let it finish before the process exits. Ctrl-C stops it.
    if (session.playing) {
      // Show the result now, not after the music.
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else for (const part of res.content) console.log(part.text ?? JSON.stringify(part));
      res.content = [];
      shown = true;
      if (process.stderr.isTTY) process.stderr.write("playing (Ctrl-C stops)\n");
      process.once("SIGINT", () => void session.stop());
      await session.finished();
    }
    return res;
  });
  if (!shown) {
    if (flags.json) console.log(JSON.stringify(r, null, 2));
    else for (const part of r.content) console.log(part.text ?? JSON.stringify(part));
  }
  process.exit(r.isError ? 1 : 0);
}

function cmdSetup(client = "claude") {
  const name = flags.name ?? (flags.fake ? "sp404-sim" : "sp404");
  const args = [join(import.meta.dir, "cli.ts"), "mcp"];
  if (flags.fake) args.push("--fake", ...(flags["fake-play"] ? ["--fake-play"] : []));
  if (flags.firmware) args.push("--firmware", flags.firmware);
  if (flags["midi-mode"]) args.push("--midi-mode", midiMode);
  for (const k of ["port", "midi"] as const) if (flags[k]) args.push(`--${k}`, flags[k]!);
  const bun = process.execPath;
  const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
  switch (client) {
    case "claude":
      console.log(`Run this once:\n\n  claude mcp add -s user ${name} -- ${[bun, ...args].map(q).join(" ")}\n\nThen start claude. Starter prompts: /mcp__${name}__jam, coach, teach, produce.`);
      return;
    case "opencode":
      console.log(`Add this to ~/.config/opencode/opencode.json (or opencode.json in a project):\n`);
      console.log(JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp: { [name]: { type: "local", command: [bun, ...args], enabled: true } } }, null, 2));
      console.log(`\nThen start opencode. Starter prompts: /${name}:jam, coach, teach, produce.`);
      return;
    case "json":
      console.log(JSON.stringify({ mcpServers: { [name]: { command: bun, args } } }, null, 2));
      return;
    default:
      die("setup takes claude, opencode or json");
  }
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
  coach: "coach was removed. Connect your agent with `404-agent mcp` and ask it to coach you.",
  review: "review was removed. Connect your agent with `404-agent mcp` and ask it to review your playing.",
  generate: "generate was removed. Connect your agent with `404-agent mcp` and ask it for a pattern.",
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
  tools: () => cmdTools(rest[0]),
  call: () => cmdCall(rest[0], rest[1]),
  setup: () => cmdSetup(rest[0]),
  "sim-reset": cmdSimReset,
};

if (removed[cmd]) die(removed[cmd]);
const run = commands[cmd];
if (!run) die(`unknown command "${cmd}". Run: 404-agent help`);
try {
  await run();
} catch (e) {
  if (e instanceof WriteRefused || e instanceof DeviceUnavailable) die(e.message);
  die(e instanceof Error ? e.message : String(e));
}
