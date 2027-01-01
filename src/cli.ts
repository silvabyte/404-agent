#!/usr/bin/env bun
/**
 * 404-agent: a live connection between your SP-404MKII and the agent you already use.
 * `404-agent link` serves it through a server (mcp.404agent.dev or your own), `404-agent mcp` straight over stdio.
 * The other commands are plumbing for humans.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Schedule, type Scope } from "effect";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import pkg from "../package.json" with { type: "json" };
import { accessScript, hasAccess, unitPorts } from "./device/access";
import { identifyApp1 } from "./device/firmware";
import type { FirmwareMode } from "./device/safety";
import { findSerialPorts } from "./device/transport";
import { attempt, messageOf, type UnitError } from "./errors";
import { HOME, dir, loadConfig, saveConfig, type Config } from "./config";
import { renderGrid } from "./formats/grid";
import { padLabel, parsePadLabel, patternFileName, projectDir } from "./formats/pads";
import { padsIn } from "./formats/compose";
import { parsePattern } from "./formats/pattern";
import { tempoHeard } from "./formats/project";
import { snapshotProject } from "./projects/snapshot";
import { findSp404Midi, listMidi, midiCheck } from "./midi/io";
import type { MidiMapOptions, MidiMode } from "./midi/map";
import { audition } from "./midi/audition";
import { loadProject, openDevice, openMidiPort, serialThere, type Device, type DeviceOptions } from "./live/device";
import { LiveSession, Session } from "./live/session";
import { readPadNames } from "./live/view";
import { computerLayer, createServer, type ComputerOptions } from "./mcp/server";
import { localClient, type LocalClient, type ToolResult } from "./mcp/local";
import { remoteFiles } from "./mcp/files";
import { LocalAccount, unreachable, type AccountError, type AccountInfo } from "./link/account";
import { addToClaude, claudeCode } from "./link/claude";
import { follow } from "./link/follow";
import { Link } from "./link/link";
import { askRelease, linkSocket as socketFor, listen } from "./link/release";
import { canService, restartService, serviceInstalled, startService, stopService } from "./link/service";
import { testRun } from "./link/mark";
import { Recorder, recordings, type Via } from "./sessions/recorder";
import { readRecording, story, summary } from "./sessions/show";
import { SELF } from "./self";
import type { KeyInfo } from "./server/account";
import { DEFAULT_SERVER } from "./server/protocol";

const HELP = `404-agent ${pkg.version}: connect Claude Code (or any MCP client) to a Roland SP-404MKII

Usage: 404-agent <command> [options]

Start here
  doctor                 Find the unit and check access
  setup [claude|opencode|app|json]   Connect an agent (app: Claude Desktop, claude.ai and others)
  setup claude --print   Print the line for Claude Code instead of running it (it has a private key in it)
  access                 Linux: let your user open the 404 (doctor and setup do this too)
  link [CODE]            Link this computer, and keep it linked in the background
  unlink                 Stop that
  restart                Start the background link again
  account                Show your account: its agents and computers
  account code           Get a code for another computer or app
  account remove ID      Disconnect one agent or computer (its ID or name, from account)
  account delete         Delete the account

Your own server
  setup claude --local   No server: your agent starts 404-agent on this computer
  serve                  Run the server yourself (--port 4404, --host 127.0.0.1, --url https://...)
  config set server URL  Use it on this computer
  stats                  Show the server's usage (--days 30, --key KEY)
  stats export           Print every row behind it, as JSON
  stats forget app NAME  Delete an app's counts and print them (or: account ID)

Scripts
  tools [NAME]           List the tools an agent gets, or show one tool's inputs
  call TOOL [JSON]       Run one tool, e.g. call set_pad '{"pad":"A1","settings":{"level":100}}'
                         (JSON from stdin with -; --json prints the raw result)

Undo
  changes                List changes you can undo
  undo [N] / redo [N]    Undo or redo the last N changes (default 1)

What happened
  sessions               List the recorded sessions: what agents asked for, and what went to the 404
  sessions show [NAME]   One of them, step by step (default: the last one; --wire: every message to
                         and from the 404; --json: as recorded)

More
  watch                  Print pad hits as you play
  status                 Show the current project, bank and pad
  ls [PATH]              List files on the unit (SD: for the card)
  show --pattern A1      Print a pattern as a step grid (or: show FILE.BIN)
  snapshot               Back up the current project (--with-samples to include audio)
  history                List backups
  audition FILE.BIN      Play a pattern file on the unit (--bpm N, --loops N)
  config set KEY VALUE   Save firmware, port, midi, midiMode, server or sessions (no args: show settings)
  mcp                    The MCP server your agent starts itself. On a linked computer it uses the 404
                         wherever it's plugged in; with --local, always this computer's

Options
  --firmware stock|doomos|auto   What the unit runs (default auto)
  --project N            Project 1-16 (default: the current one)
  --port PATH            Serial port (default: auto-detect)
  --midi NAME            MIDI port, as doctor shows it (default: auto-detect)
  --midi-mode A|B        The unit's MIDI Mode setting (default A)
  --server URL           The server to use (default ${DEFAULT_SERVER})

Every change is saved to ${HOME}/history and can be undone. Firmware files are never written.
Sessions are recorded in ${HOME}/sessions, on this computer only. To stop that: config set sessions off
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
    // For the tests: a simulated unit (and player). Left out of the help on purpose, like sim-reset.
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
    wire: { type: "boolean" },
    name: { type: "string" },
    server: { type: "string" },
    local: { type: "boolean" },
    foreground: { type: "boolean" },
    print: { type: "boolean" },
    host: { type: "string" },
    url: { type: "string" },
    data: { type: "string" },
    days: { type: "string" },
    key: { type: "string" },
  },
});

const config: Config = loadConfig();
const firmwareSetting = (flags.firmware ?? process.env.SP404_FIRMWARE ?? config.firmware ?? "auto") as FirmwareMode | "auto";
if (!["stock", "doomos", "auto", "unknown"].includes(firmwareSetting)) quit("--firmware must be stock, doomos or auto");
// A simulated 404 is never somebody using theirs.
if (flags.fake) process.env.SP404_AGENT_TEST = "1";
const midiMode = (flags["midi-mode"] ?? config.midiMode ?? "A").toUpperCase();
if (midiMode !== "A" && midiMode !== "B") quit("--midi-mode must be A or B");
const midiMap: MidiMapOptions = { mode: midiMode as MidiMode };

/** Bad options: say so before anything starts. */
function quit(msg: string): never {
  console.error(`404-agent: ${msg}`);
  process.exit(1);
}

/** Something the person asked for that can't be done. Commands clean up after themselves on the way out. */
class CliError extends Data.TaggedError("CliError")<{ readonly message: string }> {}
const die = (message: string) => Effect.fail(new CliError({ message }));

/** Everything a command can fail with. All of it is shown as one line. */
type Failure = CliError | UnitError | AccountError;
/** A command, as a generator. What it opens in its scope is closed when it ends, or when Ctrl-C ends it. */
type Command<A = void> = Effect.fn.Return<A, Failure, Scope.Scope>;

const log = (m: string) => console.error(m);

/** What Ctrl-C does instead of ending the command, while there is something else for it to stop. */
let onCtrlC: (() => void) | null = null;

const server = serverUrl(flags.server ?? process.env.SP404_SERVER ?? config.server ?? DEFAULT_SERVER);
function serverUrl(text: string): string {
  try {
    const u = new URL(text);
    if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
  } catch {}
  quit(`"${text}" isn't a server address. It looks like ${DEFAULT_SERVER}`);
}
const account = () => new LocalAccount(server, join(HOME, "account.json"));

/** The link holds the 404 while agents use it. Commands that need it take over; the next agent call takes it back. */
const linkSocket = socketFor(HOME);
const takeUnit = Effect.fnUntraced(function* (): Command {
  if (!flags.fake && (yield* askRelease(linkSocket)) === "busy") return yield* die("an agent is using the 404 right now. Try again when it's done.");
});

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

/** Open the 404, do something with it, and close it again. */
const withDevice = <A, E>(use: (d: Device) => Effect.Effect<A, E, Scope.Scope>, serial: DeviceOptions["serial"] = "required") =>
  Effect.scoped(takeUnit().pipe(Effect.andThen(openDevice(deviceOptions(serial))), Effect.flatMap(use)));

const currentProject = Effect.fnUntraced(function* (d: Device): Command<number> {
  if (flags.project) {
    const n = Number(flags.project);
    if (!Number.isInteger(n) || n < 1 || n > 16) return yield* die("--project must be 1-16");
    return n;
  }
  return (yield* d.client!.status()).project + 1;
});

/** Recordings of the simulated unit are kept apart, like its history. */
const sessionsDir = () => dir(flags.fake ? simName("sim-sessions") : "sessions");

const via: Via = positionals[0] === "link" ? "link" : positionals[0] === "mcp" ? "mcp" : "command line";
const recorder = new Recorder({
  dir: sessionsDir,
  on: () => loadConfig().sessions !== "off",
  about: { version: pkg.version, via, system: `${process.platform}-${process.arch}`, simulated: !!flags.fake, firmware: firmwareSetting, ...(testRun() ? { test: true } : {}) },
  log,
});
process.on("exit", () => recorder.flush());

/** A session that closes with its scope. Nothing is opened until start(). */
const newSession = Effect.suspend(() => LiveSession.make({ ...deviceOptions("optional"), log: (m) => { log(m); recorder.add({ type: "log", message: m }); }, recorder, patternsDir: () => dir("patterns"), historyDir, fakePlay: !!flags["fake-play"] }));

const toolServer = (session: LiveSession, computer: Partial<ComputerOptions> = {}) => createServer(pkg.version).pipe(
  Effect.provideService(Session, session),
  Effect.provide(computerLayer({ storeDir: () => dir("projects"), ...computer })),
);

/** Start connecting, and carry on. Tool calls wait for the first attempt. */
const connectInBackground = (session: LiveSession) => Effect.forkDetach(session.start(), { startImmediately: true });

/** The simulated unit gets its own history so it never mixes with the real one. */
function historyDir(): string {
  return dir(flags.fake ? simName("sim-history") : "history");
}

// ---------------------------------------------------------------- commands

/** Serve an agent over stdin and stdout until it hangs up. */
const overStdio = Effect.fnUntraced(function* (server: { connect(t: StdioServerTransport): Promise<void> }, connected: Effect.Effect<unknown>): Command {
  const transport = new StdioServerTransport();
  const over = Deferred.makeUnsafe<void>();
  const end = () => { Deferred.doneUnsafe(over, Effect.void); };
  transport.onclose = end;
  process.stdin.on("end", end);
  yield* Effect.promise(() => server.connect(transport));
  yield* connected;
  yield* Deferred.await(over);
});

const cmdMcp = Effect.fnUntraced(function* (): Command {
  const a = account();
  if (!flags.local && !flags.fake && (yield* a.key)?.follow)
    return yield* overStdio(yield* follow({ server, version: pkg.version, token: a.sharedAgentKey() }), Effect.sync(() => log(`404-agent MCP server ready, through ${server}.`)));
  yield* takeUnit();
  const session = yield* newSession;
  // Answer the client's handshake first: some clients (OpenCode) give up on a server after 5 s,
  // and opening the serial link can take longer than that. Tool calls wait for the connection.
  yield* overStdio(yield* toolServer(session), Effect.andThen(connectInBackground(session), Effect.sync(() => {
    log(`404-agent MCP server ready (${flags.fake ? "simulated unit" : "hardware"}). Changes are saved in ${historyDir()}.`);
  })));
});

const cmdWatch = Effect.fnUntraced(function* (): Command {
  yield* takeUnit();
  const session = yield* newSession;
  yield* session.start();
  const st = yield* session.status();
  console.log(`Watching: serial ${st.connection.serial ?? "none"}, MIDI ${st.connection.midi ?? "none"}, firmware ${st.firmware}. Ctrl-C to stop.`);
  if (!st.connection.midi) console.log("No USB MIDI, so pad hits have no velocity. Turn on PAD Note Out on the unit.");
  let cursor = session.events.cursor;
  const stopAt = flags.duration ? Date.now() + Number(flags.duration) * 1000 : Infinity;
  while (Date.now() < stopAt) {
    const heard = yield* session.events.wait(cursor, Math.min(1000, Math.max(0, stopAt - Date.now())));
    yield* session.view.checked();
    for (const e of heard) {
      cursor = e.seq;
      const time = new Date(e.t).toISOString().slice(11, 23);
      const { seq: _s, t: _t, type, ...rest } = e;
      if (e.type === "pad") console.log(`${time}  pad ${e.pad.padEnd(3)} ${e.name.padEnd(14)} vel ${e.velocity ?? "-"}  (${e.source})`);
      else console.log(`${time}  ${type} ${JSON.stringify(rest)}`);
    }
  }
});

const cmdDoctor = Effect.fnUntraced(function* (): Command {
  console.log(`404-agent ${pkg.version}, home: ${HOME}`);
  console.log(`firmware setting: ${firmwareSetting}${firmwareSetting === "auto" ? " (to set it: 404-agent config set firmware stock|doomos)" : ""}`);
  const given = flags.port ?? config.port;
  const ports = given ? [{ path: given, product: "as set" }] : flags.fake ? [] : yield* attempt(() => findSerialPorts());
  if (flags.fake) console.log("serial and midi: simulated unit");
  else console.log(ports.length ? `serial: ${ports.map((p) => `${p.path} (${p.product || "Roland 0582:02E7"})`).join(", ")}` : "serial: none found. Plug the unit in without a hub and power it on.");
  const midis = flags.fake ? [] : yield* attempt(() => listMidi());
  const sp = flags.fake ? undefined : yield* attempt(() => findSp404Midi());
  if (!flags.fake) console.log(midis.length ? `midi: ${midis.map((m) => `${m.path}${m.name === m.path ? "" : ` [${m.name}]`}${m.path === sp?.path ? "  <- using" : ""}`).join("\n      ")}` : `midi: none found. Check that ${midiCheck()}.`);
  if (!ports.length && !flags.fake) return;
  // A port of your own choice isn't one that access can open.
  if (!given) yield* getAccess();
  yield* withDevice((d) => Effect.gen(function* () {
    const st = yield* d.client!.status();
    console.log(`unit: project ${st.project + 1}, bank ${"ABCDEFGHIJ"[st.bank]}, pad ${st.pad + 1}${st.workingMode ? " (menu screen)" : ""}; firmware mode: ${d.firmware}`);
    const fw = yield* d.client!.stat("SD:SP404MKII_APP1.bin");
    if (fw && flags["hash-card"]) {
      console.log(`Reading SD:SP404MKII_APP1.bin to identify it (takes a while)...`);
      const id = identifyApp1(yield* d.client!.readFile("SD:SP404MKII_APP1.bin", 4 << 20));
      console.log(`SD card APP1: ${id.name ?? "unrecognised"} (sha256 ${id.sha256}). That's the file on the card, which may differ from what's installed.`);
    } else if (fw) {
      console.log(`The SD card has SP404MKII_APP1.bin. Run doctor --hash-card to identify it.`);
    }
  }).pipe(Effect.catch((e) => Effect.sync(() => console.log(`unit: no answer (${e.message})`)))));
  console.log(`\nConnect your agent: 404-agent setup claude${flags.fake ? " --fake --fake-play" : ""} (or setup opencode)`);
});

const cmdStatus = Effect.fnUntraced(function* (): Command {
  yield* withDevice((d) => Effect.gen(function* () {
    const st = yield* d.client!.status();
    const p = yield* loadProject(d.client!, st.project + 1, 0);
    const pad = st.bank * 16 + st.pad;
    const name = p.padNames[pad];
    console.log(`project ${st.project + 1}${p.settings.name ? ` "${p.settings.name}"` : ""} at ${tempoHeard(p.settings, st.bank).bpm} BPM; selected ${padLabel(pad)}${name ? ` (${name})` : ""}; ${st.position === null ? "nothing sounding" : `sounding at frame ${st.position}`}; firmware mode ${d.firmware}`);
  }));
});

const cmdLs = Effect.fnUntraced(function* (path = "ROLAND/SP-404MKII"): Command {
  yield* withDevice((d) => Effect.gen(function* () {
    for (const e of yield* d.client!.listDir(path)) {
      const st = e.isDir ? null : yield* d.client!.stat(`${path}/${e.name}`);
      console.log(`${e.isDir ? "d" : "-"} ${String(st?.size ?? "").padStart(10)}  ${e.name}`);
    }
  }));
});

const patternFile = (file: string) => attempt(() => parsePattern(readFileSync(file)));

const cmdShow = Effect.fnUntraced(function* (file?: string): Command {
  if (file) {
    console.log(renderGrid(yield* patternFile(file)));
    return;
  }
  if (!flags.pattern) return yield* die("show needs FILE.BIN or --pattern A1");
  yield* withDevice((d) => Effect.gen(function* () {
    const project = yield* currentProject(d);
    const slot = yield* attempt(() => parsePadLabel(flags.pattern!));
    const path = `${projectDir(project)}/PTN/${patternFileName(slot)}`;
    if (!(yield* d.client!.stat(path))) return yield* die(`project ${project} has no pattern ${padLabel(slot)}`);
    console.log(`Project ${project}, pattern ${padLabel(slot)}:`);
    const bytes = yield* d.client!.readFile(path);
    const pattern = yield* attempt(() => parsePattern(bytes));
    console.log(renderGrid(pattern, yield* readPadNames(d.client!, project, padsIn(pattern))));
  }));
});

const cmdSnapshot = Effect.fnUntraced(function* (): Command {
  yield* withDevice((d) => Effect.gen(function* () {
    const project = yield* currentProject(d);
    const store = dir("projects");
    console.log(`Backing up project ${project} to ${store}...`);
    const r = yield* snapshotProject(d.client!, project, store, { withSamples: !!flags["with-samples"], log: console.log });
    console.log(`${r.files} file(s) saved to ${r.dir}${r.commit ? `, commit ${r.commit}` : ", no changes since the last snapshot"}.`);
    if (r.unknown.length) console.log(`Kept as is (probably DOOM OS data): ${r.unknown.join(", ")}`);
    console.log(`Summary: ${join(r.dir, "README.md")}`);
  }));
});

const cmdHistory = Effect.fnUntraced(function* (): Command {
  const store = join(HOME, "projects");
  if (!existsSync(join(store, ".git"))) return yield* die("no backups yet. Run: 404-agent snapshot");
  const r = Bun.spawnSync(["git", "-C", store, "log", "--stat", "--format=%h %ad %s", "--date=short"]);
  process.stdout.write(r.stdout);
});

const cmdAudition = Effect.fnUntraced(function* (file?: string): Command {
  if (!file) return yield* die("audition needs a pattern file");
  yield* withDevice((d) => Effect.gen(function* () {
    const port = yield* openMidiPort({ midi: flags.midi ?? config.midi, log }, d.fake);
    if (!port) return yield* die("no MIDI port. Run: 404-agent doctor");
    const bpm = Number(flags.bpm ?? 90), loops = Number(flags.loops ?? 2);
    console.log(`Playing ${file} on ${port.name} at ${bpm} BPM, ${loops} loop(s)...`);
    yield* audition(port, yield* patternFile(file), bpm, loops, midiMap);
  }), "off");
});

const cmdChanges = Effect.fnUntraced(function* (): Command {
  const session = yield* newSession;
  const st = session.history.stacks(20);
  console.log(`Undo stack (${st.undoDepth}, newest first):`);
  for (const e of st.undo) console.log(`  #${e.id}  ${e.at.slice(0, 19).replace("T", " ")}  ${e.label}`);
  console.log(`Redo stack (${st.redoDepth}):`);
  for (const e of st.redo) console.log(`  #${e.id}  ${e.label}`);
  console.log(`\nFull history: git -C ${session.history.dir} log`);
});

const cmdUndoRedo = Effect.fnUntraced(function* (which: "undo" | "redo", n?: string): Command {
  const steps = n ? Number(n) : 1;
  if (!Number.isInteger(steps) || steps < 1 || steps > 100) return yield* die(`${which} takes a count 1-100`);
  yield* takeUnit();
  const session = yield* newSession;
  yield* session.start();
  const done = yield* recorder.during(which, { steps }, session[which](steps));
  if (!done.length) console.log(`nothing to ${which}`);
  for (const d of done) {
    console.log(`${which === "undo" ? "undid" : "redid"} #${d.id}: ${d.label} (commit ${d.commit})`);
    for (const w of d.warnings) console.log(`  note: ${w}`);
  }
});

/** What happened, from the recordings. Needs no unit. */
const cmdSessions = Effect.fnUntraced(function* (op?: string, name?: string): Command {
  if (op && op !== "show") return yield* die("sessions takes show [NAME]");
  const all = yield* attempt(() => recordings(sessionsDir()));
  const off = loadConfig().sessions === "off" ? " Recording is off. To turn it on: 404-agent config set sessions on" : "";
  if (!all.length) return console.log(`No sessions recorded yet.${off || " The next time an agent uses the 404, that's the first."}`);
  if (!op) {
    for (const r of all.slice(-20)) console.log(summary(r, yield* attempt(() => readRecording(r.file))));
    return console.log(`\nNewest last. To see one: 404-agent sessions show NAME (the last one without a name)\nThe files: ${sessionsDir()}${off && `\n${off.trim()}`}`);
  }
  const found = name ? all.filter((r) => r.name.startsWith(name)) : all.slice(-1);
  if (found.length !== 1) return yield* die(found.length ? `${found.length} sessions start with ${name}: ${found.map((r) => r.name).join(", ")}` : `no session ${name}. To list them: 404-agent sessions`);
  if (flags.json) return void process.stdout.write(yield* attempt(() => readFileSync(found[0]!.file, "utf8")));
  console.log(story(yield* attempt(() => readRecording(found[0]!.file)), { wire: !!flags.wire }));
});

const cmdSimReset = Effect.sync(() => {
  for (const d of ["sim-unit", "sim-history", "sim-sessions", "sim-unit-doomos", "sim-history-doomos", "sim-sessions-doomos"]) rmSync(join(HOME, d), { recursive: true, force: true });
  console.log("The simulated unit and its history start fresh next time.");
});

const cmdConfig = Effect.fnUntraced(function* (args: string[]): Command {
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
    server: () => true,
    sessions: (v) => v === "on" || v === "off",
  };
  if (!allowed[key]?.(value)) return yield* die(`can't set ${key}=${value}. Keys: firmware (stock|doomos|auto), port, midi, midiMode (A|B), server (URL), sessions (on|off)`);
  const saved = key === "server" ? serverUrl(value) : value;
  yield* attempt(() => saveConfig({ ...config, [key]: saved }));
  console.log(`saved ${key}=${saved}`);
  // The link reads the others when it starts, and one from an older version has the firmware in its command, which wins.
  if (key !== "server" && key !== "sessions" && serviceInstalled()) console.log("This computer's link still has the old setting. To give it the new one: 404-agent link");
  if (key === "server") console.log("Now connect your agents to it: 404-agent setup claude");
});

// ---------------------------------------------------------------- scripting and setup

/** An in-process MCP client on a fresh session: what `call` and `tools` run against. */
const tools = Effect.fnUntraced(function* (needsUnit = true): Command<{ client: LocalClient; session: LiveSession }> {
  if (needsUnit) yield* takeUnit();
  const session = yield* newSession;
  const server = yield* toolServer(session);
  if (needsUnit) yield* connectInBackground(session);
  return { client: yield* localClient(server, pkg.version), session };
});

const cmdTools = Effect.fnUntraced(function* (name?: string): Command {
  const list = yield* (yield* tools(false)).client.listTools;
  if (name) {
    const t = list.find((x) => x.name === name);
    if (!t) return yield* die(`no tool "${name}". Run: 404-agent tools`);
    console.log(`${t.name}: ${t.description ?? ""}\n`);
    console.log(JSON.stringify(t.inputSchema.properties ?? {}, null, 2));
    return;
  }
  if (flags.json) return console.log(JSON.stringify(list, null, 2));
  const w = Math.max(...list.map((t) => t.name.length));
  for (const t of list) console.log(`${t.name.padEnd(w)}  ${t.title ?? ""}`);
  console.log(`\nInputs of one tool: 404-agent tools NAME. Run one: 404-agent call NAME '{...}'`);
});

const cmdCall = Effect.fnUntraced(function* (name?: string, rawArgs?: string): Command<number> {
  if (!name) return yield* die("call needs a tool name. Run: 404-agent tools");
  const text = rawArgs === "-" ? yield* Effect.promise(() => Bun.stdin.text()) : rawArgs ?? "{}";
  const args: unknown = yield* attempt(() => JSON.parse(text)).pipe(Effect.catch(() => die(`the arguments must be JSON, e.g. '{"pad":"A1"}'`)));
  if (typeof args !== "object" || args === null || Array.isArray(args)) return yield* die("the arguments must be a JSON object");
  // Progress (e.g. listenSeconds) goes to stderr on a terminal, so stdout stays clean for scripts.
  const onProgress = process.stderr.isTTY ? (m: string) => process.stderr.write(`\r${m}   `) : undefined;
  const show = (r: ToolResult) => {
    if (flags.json) console.log(JSON.stringify(r, null, 2));
    else for (const part of r.content) console.log(part.text ?? JSON.stringify(part));
  };
  // The unit is let go of before the result is shown, unless it's still playing.
  const { result, shown } = yield* Effect.scoped(Effect.gen(function* () {
    const { client, session } = yield* tools();
    const result = yield* client.callTool(name, args as Record<string, unknown>, onProgress);
    if (onProgress) process.stderr.write("\r\x1b[K");
    if (!session.playing) return { result, shown: false };
    // play_pattern plays in the background: show the result now, and let it finish before the process exits.
    show(result);
    if (process.stderr.isTTY) process.stderr.write("playing (Ctrl-C stops)\n");
    onCtrlC = () => { onCtrlC = null; Effect.runFork(session.stop()); };
    yield* session.finished();
    onCtrlC = null;
    return { result, shown: true };
  }));
  if (!shown) show(result);
  return result.isError ? 1 : 0;
});

/** The options that say which 404 this is, to pass on to a command that runs later. `saved`: without what's in the settings by then. */
function unitArgs(saved = false): string[] {
  const args: string[] = [];
  if (flags.fake) args.push("--fake", ...(flags["fake-play"] ? ["--fake-play"] : []));
  if (flags.firmware && !saved) args.push("--firmware", flags.firmware);
  if (flags["midi-mode"] && !saved) args.push("--midi-mode", midiMode);
  for (const k of ["port", "midi"] as const) if (flags[k]) args.push(`--${k}`, flags[k]!);
  return args;
}
const windows = process.platform === "win32";
/** For the shell people have here: sh, or PowerShell. */
const quoted = (args: string[]) => args.map((s) => ((windows ? /^[\w+=:,./\\~-]+$/ : /^[\w@%+=:,./-]+$/).test(s) ? s : `'${s.replace(/'/g, windows ? "''" : "'\\''")}'`)).join(" ");
/** PowerShell only runs a program with a quoted path if you say so. */
const runnable = (args: string[]) => { const line = quoted(args); return windows && line.startsWith("'") ? `& ${line}` : line; };

/** How to run this command here: by name if it's installed. */
const me = Bun.which("404-agent") ? "404-agent" : runnable(SELF);

const APPS: Record<string, string> = { claude: "Claude Code", opencode: "OpenCode", json: "MCP app" };

const cmdSetup = Effect.fnUntraced(function* (client = "claude"): Command {
  if (!(client in APPS) && client !== "app") return yield* die("setup takes claude, opencode, app or json");
  const name = flags.name ?? (flags.fake ? "sp404-sim" : "sp404");
  const print = (o: { claude: string[]; opencode: unknown; json: unknown }) => {
    if (client === "claude") {
      const claude = claudeCode(), failed = claude && !flags.print ? addToClaude(claude, name, o.claude) : null;
      const next = `Start a new Claude Code session and ask for something. One that's already open sees the 404 after a restart (claude --continue keeps the conversation).\nStarter prompts: /mcp__${name}__produce, jam, teach, practice, coach.`;
      if (claude && !flags.print && !failed) return console.log(`Connected Claude Code to the 404, as "${name}".\n\n${next}`);
      if (failed) log(`Claude Code didn't take it: ${failed}`);
      else if (!claude) log("Can't find the claude command here.");
      // Double quotes around the key work in sh, PowerShell and cmd.
      console.log(`Run this once, where you use Claude Code:\n\n  claude mcp add ${o.claude.map((x) => (/^Authorization: [\w -]+$/.test(x) ? `"${x}"` : quoted([x]))).join(" ")}\n\n${next}`);
    }
    if (client === "opencode") {
      console.log(`Add this to ~/.config/opencode/opencode.json (or opencode.json in a project):\n`);
      console.log(JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp: { [name]: o.opencode } }, null, 2));
      console.log(`\nThen start opencode. Starter prompts: /${name}:produce, jam, teach, practice, coach.`);
    }
    if (client === "json") console.log(JSON.stringify({ mcpServers: { [name]: o.json } }, null, 2));
    if (!flags.local) log(`\nThere's a private key in that. Don't show it in a screenshot or video. If it gets out, find it with ${me} account and take it out with ${me} account remove ID.`);
  };

  if (flags.local) {
    if (client === "app") return yield* die("for apps on this computer: 404-agent setup json --local");
    yield* getAccess();
    const command = [...SELF, "mcp", "--local", ...unitArgs()];
    return print({
      claude: ["-s", "user", name, "--", ...command],
      opencode: { type: "local", command, enabled: true },
      json: { command: command[0], args: command.slice(1) },
    });
  }

  const a = account();
  // The JSON is for pasting or piping, so everything else goes to stderr.
  const { created } = yield* a.ensure().pipe(Effect.catchIf(unreachable, (e) => die(`${e.message}. To work without a server: 404-agent setup ${client === "app" ? "json" : client} --local`)));
  if (created) log(`Made your account on ${server}. Do you use the 404 with another computer too? Run 404-agent account code there, then 404-agent link CODE here, and it works from both.`);
  if (!(yield* a.key)?.follow) yield* follows(a);
  yield* keepLinked();
  const url = `${server}/mcp`;
  if (client === "app") {
    console.log(`In your app's settings, add a custom connector with this address:\n\n  ${url}\n\nPress Connect. When it asks for a code, type:\n\n  ${yield* a.code()}\n\nThe code works once, for 15 minutes.`);
    return;
  }
  const authorization = `Bearer ${yield* a.agentKey(APPS[client]!)}`;
  print({
    claude: ["--transport", "http", "-s", "user", name, url, "--header", `Authorization: ${authorization}`],
    opencode: { type: "remote", url, headers: { Authorization: authorization }, oauth: false, enabled: true },
    json: { type: "http", url, headers: { Authorization: authorization } },
  });
});

// ---------------------------------------------------------------- the server side: link, account, serve, stats

/** Is there a person to type a password? Not by stdin: with `curl ... | sh` that's the script. sudo asks on the terminal itself. */
function someoneThere(): boolean {
  if (!process.stderr.isTTY) return false;
  try { closeSync(openSync("/dev/tty", "r+")); return true; } catch { return false; }
}

/** Let this user open the 404, if they can't yet. Without someone there to type a password, say how. */
const getAccess = Effect.fnUntraced(function* (): Command {
  const uid = process.getuid?.();
  if (flags.fake || process.platform !== "linux" || uid === undefined || hasAccess(uid)) return;
  if (!someoneThere()) return log(`One more step: your user can't open the 404's USB port yet. Run this in a terminal (it asks for your password once, no logout needed):\n\n  ${me} access\n`);
  yield* giveAccess(uid).pipe(Effect.catchTag("CliError", (e) => Effect.sync(() => log(`404-agent: ${e.message}`))));
});

const giveAccess = Effect.fnUntraced(function* (uid: number): Command {
  const ports = unitPorts(), input = accessScript(uid, ports), root = process.getuid?.() === 0;
  if (!root) log("Letting your user open the 404's USB port. This adds a udev rule, once, so it asks for your password.");
  const [run, ...args] = root ? ["sh"] : ["sudo", "sh"];
  const r = spawnSync(run!, args, { input, stdio: ["pipe", "inherit", "inherit"] });
  if (r.status !== 0) return yield* die(`that didn't work${r.error ? ` (${r.error.message})` : ""}, so your user can't open the 404 yet. Try again: ${me} access\nOr without sudo: ${me} access --print | su -c sh`);
  // As root it's for someone else, so there's nothing to try.
  if (!root && !hasAccess(uid)) return yield* die(`the rule is in place, but ${ports.join(" and ") || "it"} still won't open. Unplug the 404, plug it back in and run: ${me} doctor`);
  log(`Your user can open the 404 now${ports.length ? "" : ", as soon as it's plugged in"}. No need to log out.`);
});

const cmdAccess = Effect.fnUntraced(function* (): Command {
  if (process.platform !== "linux") return console.log("Nothing to do here: only Linux keeps the 404's USB port from its users. Next: 404-agent doctor");
  // With `sudo 404-agent access`, it's for whoever ran sudo.
  const uid = Number((process.getuid!() === 0 && process.env.SUDO_UID) || process.getuid!());
  if (flags.print) return void process.stdout.write(accessScript(uid, unitPorts()));
  if (hasAccess(uid)) return console.log(uid === 0 ? "root can already open the 404." : "Your user can already open the 404.");
  yield* giveAccess(uid);
});

/**
 * What the person said about the 404 itself goes in the settings. In the link's command only, it would be gone the next time
 * they run `404-agent link`, and would win from `config set`. A simulated one says nothing about theirs.
 */
const keepUnitSettings = (given: Pick<Config, "firmware" | "midiMode">) => attempt(() => {
  const now = loadConfig(), next = { ...now, ...given };
  if (!flags.fake && (next.firmware !== now.firmware || next.midiMode !== now.midiMode)) saveConfig(next);
});
const givenUnitSettings = (): Pick<Config, "firmware" | "midiMode"> => ({
  ...(flags.firmware ? { firmware: firmwareSetting } : {}),
  ...(flags["midi-mode"] ? { midiMode: midiMode as MidiMode } : {}),
});

/** Agents here that start `404-agent mcp` go where the 404 is, from now on. */
const follows = Effect.fnUntraced(function* (a: LocalAccount): Command {
  yield* a.follow();
  log("Agents on this computer use the 404 wherever it's plugged in, also the ones that start 404-agent mcp themselves. Restart those, or reconnect them with /mcp in Claude Code.");
});

/** The 404 that comes over from another computer runs there what it runs here. */
const sameFirmware = Effect.fnUntraced(function* ({ me, computers }: AccountInfo): Command {
  if (flags.fake || flags.firmware || loadConfig().firmware) return;
  const known = computers.filter((c) => c.keyId !== me && c.unit.firmware !== "unknown");
  const from = known.find((c) => c.unit.connected) ?? known[0];
  if (!from) return;
  const { firmware } = from.unit;
  yield* keepUnitSettings({ firmware });
  log(`Firmware set to ${firmware}, as on ${from.name}. To change it: 404-agent config set firmware stock|doomos|auto`);
});

/** Start (or restart) the background link, or say how to run it by hand. */
const keepLinked = Effect.fnUntraced(function* (): Command {
  yield* keepUnitSettings(givenUnitSettings());
  const command = [...SELF, "link", "--foreground", ...unitArgs(!flags.fake), "--server", server];
  yield* getAccess();
  const byHand = `Keep this running so your agents can reach the 404:\n\n  ${runnable(command)}\n`;
  if (flags.fake || !canService()) return log(byHand);
  // systemd and launchd start with a bare environment. The link runs git, ffmpeg and stty, so it needs this PATH.
  yield* startService(command, { ...(windows ? {} : { PATH: process.env.PATH ?? "/usr/bin" }), ...(process.env.SP404_AGENT_HOME ? { SP404_AGENT_HOME: HOME } : {}) });
  log("This computer is linked. It stays linked in the background.");
});

const cmdLink = Effect.fnUntraced(function* (code?: string): Command {
  const a = account();
  if (flags.foreground) return yield* runLink(a);
  if (code) {
    const agents = yield* a.join(code);
    console.log(agents.length ? `Linked. ${[...new Set(agents)].join(", ")} can use this 404 now.` : "Linked.");
    const i = yield* a.info(), others = i.keys.filter((k) => k.kind === "computer" && k.id !== i.me).map((k) => k.name);
    if (others.length) console.log(`Also on this account: ${others.join(", ")}. Not yours? Take it out with 404-agent account remove NAME`);
    yield* sameFirmware(i);
  } else if ((yield* a.ensure()).created) console.log(`Made your account on ${server}. Next: 404-agent setup claude`);
  yield* follows(a);
  yield* keepLinked();
});

const runLink = Effect.fnUntraced(function* (a: LocalAccount): Command {
  // Installed by an older version, the background link has these in its command and nowhere else.
  yield* keepUnitSettings({ ...givenUnitSettings(), ...loadConfig() });
  // At login the network may not be there yet, so wait for it. A computer that has its account needs nothing more here:
  // the link keeps dialing by itself. And one that was taken off its account shouldn't quietly make itself another.
  if (!(yield* a.key)) yield* a.ensure().pipe(
    Effect.tapError((e) => Effect.sync(() => { if (unreachable(e)) log(`${e.message}, trying again`); })),
    Effect.retry({ while: unreachable, schedule: Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]) }),
  );
  if ((yield* askRelease(linkSocket)) !== "none") return yield* die("404-agent is already linked on this computer. To stop it: 404-agent unlink");
  dir();
  const session = yield* newSession;
  const tools = yield* localClient(yield* toolServer(session, { soundsDir: () => dir("sounds"), files: remoteFiles(HOME) }), pkg.version);
  const link = new Link({ server, key: a.key, session, tools, version: pkg.version, plugged: () => !!flags.fake || serialThere(flags.port ?? config.port), log: (m) => { log(m); recorder.add({ type: "log", message: m }); } });
  yield* listen(linkSocket, link.release());
  log(yield* link.run());
});

/** A simulated 404 never had the background link (keepLinked), so unlinking one leaves the real one alone. */
const cmdUnlink = Effect.map(Effect.andThen(account().unfollow(), flags.fake ? Effect.succeed(true) : stopService), (was) => {
  console.log(was ? "Unlinked. Your agents can't reach this 404 until you run 404-agent link." : "This computer wasn't linked in the background.");
});

/** After an update, so the background link runs the new version. */
const cmdRestart = Effect.map(restartService, (was) => { console.log(was ? "Started the background link again." : "This computer isn't linked in the background."); });

/** Enough of a key's id to tell it from the others. `account remove` takes it. */
const shortId = (k: KeyInfo) => k.id.slice(0, 6);
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const keyLine = (k: KeyInfo) => `  ${k.kind.padEnd(8)}  ${k.name.padEnd(24)} added ${day(k.createdAt)}, last used ${k.lastUsedAt ? day(k.lastUsedAt) : "never"}  ${shortId(k)}`;

const cmdAccount = Effect.fnUntraced(function* (op?: string, name?: string): Command {
  const a = account();
  if (!(yield* a.key)) return yield* die(`this computer has no account on ${server} yet. Run: 404-agent setup claude`);
  if (op === "code") return console.log(`${yield* a.code()}\n\nWorks once, for 15 minutes. Type it when an app asks. Or run 404-agent link CODE on another computer, and the 404 works from both, whichever it's plugged into.`);
  if (op === "remove") {
    if (!name) return yield* die("remove needs an ID or a name from 404-agent account");
    // Several can have the same name (every Claude Code does), so only one is taken out at a time.
    const { keys } = yield* a.info(), named = keys.filter((k) => k.name.toLowerCase() === name.toLowerCase());
    const found = named.length ? named : keys.filter((k) => k.id.startsWith(name.toLowerCase()));
    if (!found.length) return yield* die(`nothing on this account is called "${name}". See the names and IDs with 404-agent account`);
    if (found.length > 1) return yield* die(`${found.length} on this account match "${name}". Remove the one you mean by its ID, e.g. 404-agent account remove ${shortId(found[0]!)}\n\n${found.map(keyLine).join("\n")}`);
    for (const k of yield* a.remove(found[0]!.id)) console.log(`Removed ${k.name}. It can't use this account any more.`);
    return;
  }
  if (op === "delete") {
    yield* a.destroy();
    if (!flags.fake && serviceInstalled()) yield* stopService;
    return console.log("Deleted your account and its usage counts. Your undo history is still on this computer.");
  }
  if (op) return yield* die("account takes code, remove ID or delete");
  const i = yield* a.info();
  console.log(`Account ${i.id} on ${server}\n`);
  const on = new Map(i.computers.map((c) => [c.keyId, c]));
  for (const k of i.keys.filter((x) => x.kind === "computer")) {
    const c = on.get(k.id);
    console.log(`  computer  ${k.name.padEnd(24)} ${c ? (c.unit.connected ? "linked, 404 plugged in" : "linked, no 404 plugged in") : "offline"}${k.id === i.me ? " (this one)" : ""}  ${shortId(k)}`);
  }
  for (const k of i.keys.filter((x) => x.kind !== "computer")) console.log(keyLine(k));
  console.log("\nTo disconnect one: 404-agent account remove ID (the last thing on its line)");
});

const cmdServe = Effect.fnUntraced(function* (): Command {
  const { serve } = yield* Effect.promise(() => import("./server/host"));
  const port = Number(flags.port ?? 4404), data = flags.data ?? dir("server");
  if (!Number.isInteger(port) || port < 0 || port > 65535) return yield* die("--port must be a number");
  const publicUrl = flags.url ? serverUrl(flags.url) : undefined;
  const s = yield* serve({ port, hostname: flags.host ?? "127.0.0.1", dir: data, version: pkg.version, publicUrl, statsKey: process.env.STATS_KEY });
  const url = publicUrl ?? s.url;
  console.log(`404-agent server: ${url}\n\nOn the computer with the 404:\n\n  404-agent config set server ${url}\n  404-agent setup claude\n\nUsage: ${url}/stats (password in ${process.env.STATS_KEY ? "STATS_KEY" : join(data, "stats-key")})\nAccounts are kept in ${data}. Ctrl-C stops it.`);
  yield* Effect.never;
});

const cmdStats = Effect.fnUntraced(function* (op?: string, kind?: string, name?: string): Command {
  const file = join(HOME, "stats-key");
  const key = flags.key ?? process.env.STATS_KEY ?? (existsSync(file) ? readFileSync(file, "utf8").trim() : null);
  if (!key) return yield* die(`stats need the server's stats key. Pass --key, or save it in ${file}`);
  const ask = <A>(f: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: f, catch: (e) => new CliError({ message: messageOf(e) }) });
  const get = Effect.fnUntraced(function* (path: string, method = "GET"): Command<unknown> {
    const r = yield* ask((signal) => fetch(`${server}${path}`, { method, headers: { authorization: `Basic ${btoa(`stats:${key}`)}` }, signal }));
    if (!r.ok) return yield* die(r.status === 401 ? "that stats key is wrong" : `${server} answered ${r.status}`);
    return yield* ask(() => r.json());
  });
  if (op === "export") return console.log(JSON.stringify(yield* get("/stats/export"), null, 2));
  if (op === "forget") {
    if ((kind !== "app" && kind !== "account") || !name) return yield* die("forget takes app NAME or account ID");
    return console.log(JSON.stringify(yield* get(`/stats.json?${new URLSearchParams({ [kind]: name })}`, "DELETE"), null, 2));
  }
  if (op) return yield* die("stats takes export or forget");
  const s = (yield* get(`/stats.json?days=${encodeURIComponent(flags.days ?? "30")}`)) as import("./server/directory").Report;
  if (flags.json) return console.log(JSON.stringify(s, null, 2));
  const t = s.totals;
  console.log(`${server}, last ${s.daily.length} days\n`);
  console.log(`  ${t.active7} accounts active this week, ${t.active30} in 30 days`);
  console.log(`  ${t.accounts} accounts made, ${t.linked} linked a computer, ${t.used} used a tool`);
  console.log(`  ${t.calls} tool calls, all time\n`);
  for (const c of s.clients) console.log(`  ${c.client.padEnd(24)} ${c.accounts} accounts, ${c.connects} connections, ${c.calls} calls`);
  if (s.tools.length) console.log("");
  for (const x of s.tools.slice(0, 15)) console.log(`  ${x.tool.padEnd(24)} ${x.calls} calls, ${x.errors} errors`);
  console.log(`\nCharts: ${server}/stats`);
});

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

const commands: Record<string, () => Effect.Effect<number | void, Failure, Scope.Scope>> = {
  mcp: cmdMcp,
  watch: cmdWatch,
  doctor: cmdDoctor,
  access: cmdAccess,
  status: cmdStatus,
  ls: () => cmdLs(rest[0]),
  show: () => cmdShow(rest[0]),
  snapshot: cmdSnapshot,
  history: cmdHistory,
  changes: cmdChanges,
  sessions: () => cmdSessions(rest[0], rest[1]),
  undo: () => cmdUndoRedo("undo", rest[0]),
  redo: () => cmdUndoRedo("redo", rest[0]),
  audition: () => cmdAudition(rest[0]),
  config: () => cmdConfig(rest),
  tools: () => cmdTools(rest[0]),
  call: () => cmdCall(rest[0], rest[1]),
  setup: () => cmdSetup(rest[0]),
  link: () => cmdLink(rest[0]),
  unlink: () => cmdUnlink,
  restart: () => cmdRestart,
  account: () => cmdAccount(rest[0], rest[1]),
  serve: cmdServe,
  stats: () => cmdStats(...rest),
  "sim-reset": () => cmdSimReset,
};

if (removed[cmd]) quit(removed[cmd]);
const command = commands[cmd];
if (!command) quit(`unknown command "${cmd}". Run: 404-agent help`);

/** These run until they're told to stop, so stopping them is a normal end (systemd restarts the link on anything else). */
const untilStopped = cmd === "mcp" || cmd === "serve" || cmd === "watch" || (cmd === "link" && flags.foreground);
const running = Effect.runFork(Effect.scoped(command()));
let signalled = 0;
/** Close what's open, and finish a change to the unit that's under way. Asked twice, just stop. */
function stop(code: number) {
  if (signalled) process.exit(signalled);
  signalled = code;
  running.interruptUnsafe();
}
process.on("SIGINT", () => (onCtrlC ? onCtrlC() : stop(130)));
process.on("SIGTERM", () => stop(143));

const exit = await Effect.runPromise(Fiber.await(running));
let code = Exit.isSuccess(exit) ? exit.value ?? 0 : 1;
if (Exit.isFailure(exit)) {
  if (signalled) code = untilStopped ? 0 : signalled;
  else console.error(`404-agent: ${messageOf(Cause.squash(exit.cause))}`);
}
// Whatever is still open (a socket the server hasn't closed) shouldn't keep the command alive. Output comes first.
await new Promise((done) => process.stdout.write("", done));
process.exit(code);
