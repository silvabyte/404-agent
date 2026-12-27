#!/usr/bin/env bun
/**
 * 404-agent: an AI co-producer and practice coach for the Roland SP-404MKII, over USB.
 * Run `404-agent help` for commands.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Sp404Client, type PadHit } from "./device/client";
import { FakeSp404 } from "./device/fake";
import { identifyApp1, unknownProjectEntries } from "./device/firmware";
import { WriteRefused, type FirmwareMode } from "./device/safety";
import { findSerialPorts, SerialTransport, serialOpenHint } from "./device/transport";
import { HOME, dir, loadConfig, saveConfig, type Config } from "./config";
import { renderGrid } from "./formats/grid";
import { padLabel, parsePadLabel, patternFileName, projectDir, slotFromPatternFileName } from "./formats/pads";
import { parsePadconf } from "./formats/padconf";
import { parsePattern, serializePattern, type Pattern } from "./formats/pattern";
import { patternToSmf } from "./formats/smf";
import { Coach, type Tip } from "./coach/coach";
import { llmReview, llmTip } from "./coach/llm";
import { transcribe } from "./coach/analysis";
import { describeApiError } from "./agent/claude";
import { euclidPattern, generateWithClaude, type ProjectContext } from "./agent/generate";
import { snapshotProject } from "./projects/snapshot";
import { findSp404Midi, listRawMidi, midiOpenHint, openRawMidi, type MidiPort } from "./midi/io";
import { MidiParser } from "./midi/parse";
import { noteToPad, type MidiMapOptions, type MidiMode } from "./midi/map";
import { audition } from "./midi/audition";

const HELP = `404-agent: AI co-producer and practice coach for the Roland SP-404MKII (stock 5.52 or DOOM OS)

Usage: 404-agent <command> [options]

Commands
  doctor                     Find the unit's USB serial + MIDI ports and show settings
  status                     Show current project / bank / pad from the unit
  coach                      Live coaching while you play (Ctrl-C to stop and save)
      --bpm N                  Grid tempo (default: MIDI clock, else estimated)
      --llm                    Add Claude's tips on top of the built-in coach
      --llm-every S            Seconds between Claude tips (default 30)
      --replay FILE            Re-run a saved session log instead of listening
      --duration S             Stop after S seconds
      --no-serial              Listen to MIDI only (no USB serial link)
  review FILE                Post-session review of a saved session log (--llm for Claude)
  snapshot [--project N]     Pull a project into the local git store (read-only on the unit)
      --with-samples           Also download the .SMP sample files
  history                    Show the snapshot store's git log
  ls [PATH]                  List a directory on the unit (SD: prefix for the SD card)
  show --project N --pattern A1 | show FILE.BIN
                             Print a pattern as a step grid
  generate "PROMPT"          Write a new pattern with Claude, in this project's pad names
      --project N  --bars N    Context project (default: current) and length
      --euclid SPEC            Offline instead: e.g. "A1:4,A3:7,A2:2:4" (pad:pulses[:rotate])
      --audition               Play it on the unit over USB MIDI
      --write SLOT             Write it to pattern SLOT (e.g. A5) on the unit; needs --allow-writes
  audition FILE.BIN [--bpm N] Play a pattern file on the unit over USB MIDI
  config set KEY VALUE       Persist firmware|port|midi|midiMode (in ${HOME}/config.json)

Global options
  --firmware stock|doomos|auto   What the unit runs (default auto; affects tips and write safety)
  --port PATH                    Serial port (default: auto-detect Roland 0582:02E7)
  --midi PATH                    ALSA rawmidi device (default: auto-detect "SP-404MKII")
  --midi-mode A|B                The unit's MIDI Mode setting (default A)
  --allow-writes                 Opt in to writing pattern/chain files and SD:IMPORT audio
  --doomos-pattern-writes        Allow pattern writes even under DOOM OS (untested, off by default)
  --fake                         Use a simulated unit (no hardware needed)
  --fake-play                    With --fake: simulate someone playing, for coach demos

404-agent never writes firmware or firmware-named files, whatever the flags.
`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    firmware: { type: "string" },
    port: { type: "string" },
    midi: { type: "string" },
    "midi-mode": { type: "string" },
    "allow-writes": { type: "boolean" },
    "doomos-pattern-writes": { type: "boolean" },
    fake: { type: "boolean" },
    "fake-play": { type: "boolean" },
    bpm: { type: "string" },
    llm: { type: "boolean" },
    "llm-every": { type: "string" },
    replay: { type: "string" },
    duration: { type: "string" },
    "no-serial": { type: "boolean" },
    project: { type: "string" },
    pattern: { type: "string" },
    "with-samples": { type: "boolean" },
    bars: { type: "string" },
    euclid: { type: "string" },
    audition: { type: "boolean" },
    write: { type: "string" },
    out: { type: "string" },
    loops: { type: "string" },
    "hash-card": { type: "boolean" },
  },
});

const config: Config = loadConfig();
const firmwareFlag = (flags.firmware ?? process.env.SP404_FIRMWARE ?? config.firmware ?? "auto") as FirmwareMode | "auto";
if (!["stock", "doomos", "auto", "unknown"].includes(firmwareFlag)) die(`--firmware must be stock, doomos or auto`);
const midiMap: MidiMapOptions = { mode: ((flags["midi-mode"] ?? config.midiMode ?? "A").toUpperCase() as MidiMode) };

function die(msg: string): never {
  console.error(`404-agent: ${msg}`);
  process.exit(1);
}

interface Session {
  client: Sp404Client | null;
  fake: FakeSp404 | null;
  firmware: FirmwareMode;
  close(): Promise<void>;
}

/** The USB paths (sysfs, /dev/ttyACM*, ALSA rawmidi, stty -F) are Linux-only; --fake works anywhere. */
function requireLinux(): void {
  if (process.platform !== "linux") die(`talking to a real unit needs Linux (this is ${process.platform}). Use --fake to try 404-agent without hardware.`);
}

/** serial: "required" dies without a unit, "optional" carries on without one, "off" never opens it. */
async function connect(opts: { serial?: "required" | "optional" | "off" } = {}): Promise<Session> {
  const mode = opts.serial ?? "required";
  const wantSerial = mode !== "off";
  let fake: FakeSp404 | null = null;
  let transport;
  if (flags.fake) {
    fake = new FakeSp404({ doomos: firmwareFlag === "doomos", midiMap });
    transport = fake.connect();
  } else if (wantSerial) {
    requireLinux();
    const port = flags.port ?? config.port ?? findSerialPorts()[0]?.path;
    if (!port && mode === "optional") {
      console.error("(no SP-404MKII serial port found; carrying on without the unit)");
    } else if (!port) {
      die("no SP-404MKII serial port found. Plug the unit in over USB-C (no hub), power it on, and run `404-agent doctor`. Use --fake to try without hardware.");
    } else {
      try {
        transport = await SerialTransport.open(port);
      } catch (e) {
        die(`could not open ${port}: ${(e as Error).message}. ${serialOpenHint(e)}`);
      }
    }
  }
  const policy = { allowWrites: !!flags["allow-writes"], firmware: "unknown" as FirmwareMode, allowDoomosPatternWrites: !!flags["doomos-pattern-writes"] };
  const client = transport ? new Sp404Client(transport, { policy, closeDelayMs: fake ? 0 : 3000 }) : null;
  const session: Session = { client, fake, firmware: "unknown", close: async () => { await client?.close(); } };
  session.firmware = await resolveFirmware(session);
  policy.firmware = session.firmware;
  return session;
}

/** Explicit setting wins. "auto" looks for non-stock data in the current project; it can't prove stock. */
async function resolveFirmware(s: Session): Promise<FirmwareMode> {
  if (firmwareFlag !== "auto") return firmwareFlag;
  if (!s.client) return "unknown";
  try {
    const st = await s.client.status();
    const names = (await s.client.listDir(projectDir(st.project + 1))).map((e) => e.name);
    if (unknownProjectEntries(names).length) return "doomos";
  } catch {}
  return "unknown";
}

async function currentProject(s: Session): Promise<number> {
  if (flags.project) {
    const n = Number(flags.project);
    if (!Number.isInteger(n) || n < 1 || n > 16) die("--project must be 1-16");
    return n;
  }
  if (!s.client) return 1;
  return (await s.client.status()).project + 1;
}

async function loadContext(s: Session, project1: number): Promise<ProjectContext> {
  const ctx: ProjectContext = { name: null, tempo: 90, padNames: new Array(160).fill(""), existing: [] };
  if (!s.client) return ctx;
  const base = projectDir(project1);
  if (await s.client.stat(`${base}/PADCONF.BIN`)) {
    const c = parsePadconf(await s.client.readFile(`${base}/PADCONF.BIN`));
    Object.assign(ctx, { name: c.name, tempo: c.tempo, padNames: c.padNames });
  }
  if (await s.client.stat(`${base}/PTN`)) {
    for (const e of (await s.client.listDir(`${base}/PTN`)).slice(0, 8)) {
      const slot = slotFromPatternFileName(e.name);
      if (slot === undefined) continue;
      try { ctx.existing.push({ slot, pattern: parsePattern(await s.client.readFile(`${base}/PTN/${e.name}`)) }); } catch {}
    }
  }
  return ctx;
}

function openMidi(s: Session): MidiPort | null {
  if (s.fake) return s.fake.midiPort();
  const path = flags.midi ?? config.midi ?? findSp404Midi()?.path;
  if (!path) return null;
  try {
    return openRawMidi(path);
  } catch (e) {
    console.error(`(could not open MIDI ${path}: ${(e as Error).message}. ${midiOpenHint(e)})`);
    return null;
  }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

// ---------------------------------------------------------------- commands

async function cmdDoctor() {
  console.log(`404-agent home: ${HOME}`);
  console.log(`firmware setting: ${firmwareFlag}${firmwareFlag === "auto" ? " (set it: 404-agent config set firmware stock|doomos)" : ""}`);
  const ports = findSerialPorts();
  console.log(ports.length ? `serial: ${ports.map((p) => `${p.path} (${p.product || "Roland 0582:02E7"})`).join(", ")}` : "serial: none found (unit off, not plugged in, or connected through a hub?)");
  const midis = listRawMidi();
  const sp = findSp404Midi();
  console.log(midis.length ? `midi: ${midis.map((m) => `${m.path} [${m.name}]${m === sp ? "  <- using" : ""}`).join("\n      ")}` : "midi: no ALSA rawmidi devices");
  console.log(`claude: ${process.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY set" : "using `ant auth login` profile if present (only needed for --llm and generate)"}`);
  if (ports.length || flags.fake) {
    const s = await connect();
    try {
      const st = await s.client!.status();
      console.log(`unit: project ${st.project + 1}, bank ${"ABCDEFGHIJ"[st.bank]}, pad ${st.pad + 1}${st.workingMode ? " (menu screen)" : ""}; firmware mode: ${s.firmware}`);
      const fw = await s.client!.stat("SD:SP404MKII_APP1.bin");
      if (fw && flags["hash-card"]) {
        console.log(`reading SD:SP404MKII_APP1.bin (${fw.size} bytes) to identify it; this takes a while over serial...`);
        const id = identifyApp1(await s.client!.readFile("SD:SP404MKII_APP1.bin", 4 << 20));
        console.log(`SD card APP1: ${id.name ?? "unrecognised"} (sha256 ${id.sha256}). This is what's on the card, not necessarily what's flashed.`);
      } else if (fw) {
        console.log(`note: the SD card holds SP404MKII_APP1.bin (${fw.size} bytes); --hash-card identifies it (stock 5.52 or DOOM OS 0.7.4).`);
      }
    } catch (e) {
      console.log(`unit: no answer (${(e as Error).message})`);
    } finally {
      await s.close();
    }
  }
}

async function cmdStatus() {
  const s = await connect();
  try {
    const st = await s.client!.status();
    const conf = await loadContext(s, st.project + 1);
    console.log(`project ${st.project + 1}${conf.name ? ` "${conf.name}"` : ""} at ${conf.tempo} BPM; selected ${padLabel(st.bank * 16 + st.pad)}${conf.padNames[st.bank * 16 + st.pad]?.trim() ? ` (${conf.padNames[st.bank * 16 + st.pad]!.trim()})` : ""}; ${st.position === null ? "nothing sounding" : `sounding at frame ${st.position}`}; firmware mode ${s.firmware}`);
  } finally {
    await s.close();
  }
}

async function cmdLs(path = "ROLAND/SP-404MKII") {
  const s = await connect();
  try {
    for (const e of await s.client!.listDir(path)) {
      const st = e.isDir ? null : await s.client!.stat(`${path}/${e.name}`);
      console.log(`${e.isDir ? "d" : "-"} ${String(st?.size ?? "").padStart(10)}  ${e.name}`);
    }
  } finally {
    await s.close();
  }
}

async function cmdShow(file?: string) {
  if (file) {
    console.log(renderGrid(parsePattern(readFileSync(file))));
    return;
  }
  if (!flags.pattern) die("show needs FILE.BIN or --pattern A1");
  const s = await connect();
  try {
    const project = await currentProject(s);
    const slot = parsePadLabel(flags.pattern);
    const path = `${projectDir(project)}/PTN/${patternFileName(slot)}`;
    if (!(await s.client!.stat(path))) die(`project ${project} has no pattern ${padLabel(slot)}`);
    const ctx = await loadContext(s, project);
    console.log(`Project ${project}, pattern ${padLabel(slot)}:`);
    console.log(renderGrid(parsePattern(await s.client!.readFile(path)), Object.fromEntries(ctx.padNames.map((n, i) => [i, n]))));
  } finally {
    await s.close();
  }
}

async function cmdSnapshot() {
  const s = await connect();
  try {
    const project = await currentProject(s);
    const store = dir("projects");
    console.log(`Snapshotting project ${project} into ${store} (read-only on the unit)...`);
    const r = await snapshotProject(s.client!, project, store, { withSamples: !!flags["with-samples"], log: console.log });
    console.log(`${r.files} file(s) saved to ${r.dir}${r.commit ? `, commit ${r.commit}` : ", no changes since the last snapshot"}.`);
    if (r.unknown.length) console.log(`Non-stock entries kept as-is (DOOM OS data?): ${r.unknown.join(", ")}`);
    console.log(`See ${join(r.dir, "README.md")}; diff with: git -C ${store} log -p`);
  } finally {
    await s.close();
  }
}

async function cmdHistory() {
  const store = join(HOME, "projects");
  if (!existsSync(join(store, ".git"))) die("no snapshots yet; run `404-agent snapshot`");
  const r = Bun.spawnSync(["git", "-C", store, "log", "--stat", "--format=%h %ad %s", "--date=short"]);
  process.stdout.write(r.stdout);
}

function savePatternFiles(p: Pattern, bpm: number, name: string): string {
  const out = flags.out ?? dir("patterns");
  writeFileSync(join(out, `${name}.BIN`), serializePattern(p));
  writeFileSync(join(out, `${name}.mid`), patternToSmf(p, bpm));
  return join(out, name);
}

async function cmdGenerate(prompt: string | undefined) {
  if (!prompt && !flags.euclid) die('generate needs a prompt, e.g. 404-agent generate "boom bap with ghost snares", or --euclid SPEC');
  const s = await connect({ serial: flags.write ? "required" : "optional" });
  try {
    const project = await currentProject(s);
    const ctx = await loadContext(s, project);
    const bars = flags.bars ? Number(flags.bars) : undefined;
    let pattern: Pattern;
    if (flags.euclid) {
      pattern = euclidPattern(flags.euclid, bars ?? 1);
    } else {
      console.log(`Asking Claude for a pattern using project ${project}'s pads...`);
      try {
        const g = await generateWithClaude(prompt!, ctx, bars);
        pattern = g.pattern;
        console.log(g.explanation + (g.dropped ? ` (${g.dropped} note(s) on unknown pads or out of range dropped)` : ""));
      } catch (e) {
        die(describeApiError(e));
      }
    }
    console.log(renderGrid(pattern, Object.fromEntries(ctx.padNames.map((n, i) => [i, n]))));
    const base = savePatternFiles(pattern, ctx.tempo, `gen-${stamp()}`);
    console.log(`Saved ${base}.BIN and ${base}.mid`);
    if (flags.audition) await doAudition(s, pattern, ctx.tempo);
    if (flags.write) {
      const slot = parsePadLabel(flags.write);
      const path = `${projectDir(project)}/PTN/${patternFileName(slot)}`;
      if (await s.client!.stat(path)) console.log(`Pattern ${padLabel(slot)} exists; a snapshot first is wise (404-agent snapshot). Overwriting.`);
      await s.client!.writePatternLive(project, path, serializePattern(pattern));
      console.log(`Wrote pattern ${padLabel(slot)} to project ${project}. It plays from pattern select now.`);
    }
  } catch (e) {
    if (e instanceof WriteRefused) die(e.message);
    throw e;
  } finally {
    await s.close();
  }
}

async function doAudition(s: Session, p: Pattern, bpm: number) {
  const port = openMidi(s);
  if (!port) die("no MIDI port for audition; is the unit connected? (404-agent doctor)");
  const loops = Number(flags.loops ?? 2);
  console.log(`Auditioning on ${port.name} at ${bpm} BPM, ${loops} loop(s)...`);
  await audition(port, p, bpm, loops, midiMap);
  await port.close();
}

async function cmdAudition(file?: string) {
  if (!file) die("audition needs a pattern file");
  const s = await connect({ serial: "off" });
  await doAudition(s, parsePattern(readFileSync(file)), Number(flags.bpm ?? 90));
}

function printTip(t: Tip | { text: string; level: string }, prefix = "") {
  const icon = t.level === "praise" ? "✓" : t.level === "nudge" ? "→" : "·";
  console.log(`${icon} ${prefix}${t.text}`);
}

async function cmdCoach() {
  const replay = flags.replay;
  const s: Session = replay
    ? { client: null, fake: null, firmware: firmwareFlag === "auto" ? "unknown" : firmwareFlag, close: async () => {} }
    : await connect({ serial: flags["no-serial"] ? "off" : "optional" });
  const project = s.client ? await currentProject(s) : 1;
  const ctx = s.client ? await loadContext(s, project) : { padNames: new Array(160).fill(""), tempo: 90 };
  const coach = new Coach({ bpm: flags.bpm ? Number(flags.bpm) : undefined, padNames: ctx.padNames, firmware: s.firmware });
  const logPath = join(dir("sessions"), `${stamp()}.jsonl`);
  const started = Date.now();
  const log = (o: object) => { if (!replay) appendFileSync(logPath, JSON.stringify(o) + "\n"); };
  log({ type: "start", t: started, firmware: s.firmware, project, bpm: coach.opts.bpm ?? null, padNames: ctx.padNames });

  const onHit = (h: PadHit) => { coach.hit(h); log({ type: "hit", ...h }); };
  let midiOpen = false;
  let midi: MidiPort | null = null;
  if (!replay) {
    midi = openMidi(s);
    if (midi) {
      midiOpen = true;
      const parser = new MidiParser();
      midi.onMessage((b) => {
        const now = Date.now();
        for (const ev of parser.push(b)) {
          if (ev.type === "noteon") {
            const p = noteToPad(ev.channel, ev.note, midiMap);
            if (p?.kind === "pad") onHit({ t: now, pad: p.pad, velocity: ev.velocity, source: s.fake ? "fake" : "midi" });
          } else if (ev.type === "clock") coach.clock(now);
          else if (ev.type === "start") coach.start(now);
        }
      });
    }
    if (s.client) {
      // MIDI sees every hit with velocity and exact timing; serial status is only a fallback.
      s.client.onHit((h) => { if (!midiOpen) onHit(h); });
      s.client.setPollInterval(midi ? 500 : 100);
      s.client.start();
    }
    if (!midi && !s.client) die("nothing to listen to: no MIDI port and no serial link");
    console.log(`Coaching on ${[midi && `MIDI (${midi.name})`, s.client && "USB serial"].filter(Boolean).join(" + ")}. Firmware mode: ${s.firmware}. Play! Ctrl-C to stop.`);
    if (!midi) console.log("· No USB MIDI port found, so I'm following pads over serial (no velocity). See README: PAD Note Out.");
  }

  // Simulated player for --fake demos: a boom-bap loop at 90 BPM that rushes the hats and plays at a fixed velocity.
  let fakeTimer: ReturnType<typeof setTimeout> | null = null;
  if (s.fake && flags["fake-play"]) {
    const bpm = 90, p16 = 60000 / bpm / 4;
    const groove: Array<[number, number, number]> = [[0, 0, 0], [4, 1, 0], [10, 0, 0], [12, 1, 0], ...[0, 2, 4, 6, 8, 10, 12, 14].map((st) => [st, 2, -18] as [number, number, number])];
    let bar = 0;
    const playBar = () => {
      for (const [step, pad, skew] of groove) setTimeout(() => s.fake!.hit(pad, 100), Math.max(0, step * p16 + skew + (Math.random() - 0.5) * 8));
      bar++;
      fakeTimer = setTimeout(playBar, 16 * p16);
    };
    playBar();
  }

  let llmBusy = false;
  let lastLlm = Date.now();
  let lastLlmHits = 0;
  const llmEvery = Number(flags["llm-every"] ?? 30) * 1000;
  const tick = () => {
    for (const t of coach.tips()) { printTip(t); log({ type: "tip", ...t }); }
    if (flags.llm && !llmBusy && Date.now() - lastLlm > llmEvery && coach.all.length - lastLlmHits >= 8) {
      llmBusy = true;
      lastLlm = Date.now();
      lastLlmHits = coach.all.length;
      llmTip(coach, coach.snapshot())
        .then((t) => { printTip({ text: t.tip + (t.drill ? `  Drill: ${t.drill}` : ""), level: "nudge" }, "Claude: "); log({ type: "llm-tip", t: Date.now(), ...t }); })
        .catch((e) => console.log(`· (Claude unavailable: ${describeApiError(e)})`))
        .finally(() => { llmBusy = false; });
    }
  };
  let statusTimer = 0;
  const interval = setInterval(() => {
    tick();
    if (++statusTimer % 8 === 0) {
      const snap = coach.snapshot();
      if (snap.windowHits.length) {
        const t = snap.timing;
        console.log(`  [${snap.windowHits.length} hits/16s${snap.bpm ? `, ${snap.bpm.value} BPM (${snap.bpm.source})` : ""}${t ? `, offset ${Math.round(t.meanOffsetMs)} ms, spread ±${Math.round(t.jitterMs)} ms${t.swingPercent ? `, swing ${t.swingPercent}%` : ""}` : ""}${snap.dynamics ? `, velocity ${Math.round(snap.dynamics.mean)}±${Math.round(snap.dynamics.spread)}` : ""}]`);
      }
    }
  }, 500);

  const finish = async () => {
    clearInterval(interval);
    if (fakeTimer) clearTimeout(fakeTimer);
    await midi?.close();
    await s.close();
    const all = coach.all;
    console.log(`\nSession over: ${all.length} hits in ${((Date.now() - started) / 60000).toFixed(1)} min.`);
    if (!replay) console.log(`Log: ${logPath} (replay with: 404-agent coach --replay ${logPath}; review with: 404-agent review ${logPath} --llm)`);
    const snap = coach.snapshot(all.at(-1)?.t ?? Date.now());
    if (snap.timing && snap.windowHits.length >= 8) {
      const p = transcribe(snap.windowHits, snap.timing.bpm, snap.timing.phase, 0, coach.firstHitAt);
      console.log("\nWhat you just played (quantised):\n" + renderGrid(p, Object.fromEntries(coach.opts.padNames.map((n, i) => [i, n]))));
      if (!replay) {
        const base = savePatternFiles(p, snap.timing.bpm, `capture-${stamp()}`);
        console.log(`Saved as ${base}.BIN / .mid (write it to the unit with: 404-agent generate --help)`);
      }
    }
    process.exit(0);
  };
  process.on("SIGINT", finish);
  if (flags.duration) setTimeout(finish, Number(flags.duration) * 1000);

  if (replay) {
    const lines = readFileSync(replay, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const start = lines.find((l) => l.type === "start");
    if (start?.padNames) coach.opts.padNames = start.padNames;
    if (start?.firmware && firmwareFlag === "auto") coach.opts.firmware = start.firmware;
    const hits = lines.filter((l) => l.type === "hit") as PadHit[];
    console.log(`Replaying ${hits.length} hits from ${replay}...`);
    for (const h of hits) {
      coach.hit({ ...h, source: h.source === "serial" ? "serial" : "replay" });
      for (const t of coach.tips(h.t)) printTip(t);
    }
    await finish();
  }
}

async function cmdReview(file?: string) {
  if (!file) die("review needs a session log (see ~/.404-agent/sessions)");
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const start = lines.find((l) => l.type === "start") ?? {};
  const hits = lines.filter((l) => l.type === "hit") as PadHit[];
  if (hits.length < 8) die("not enough hits in that session to review");
  const coach = new Coach({ padNames: start.padNames ?? [], firmware: start.firmware ?? "unknown", bpm: flags.bpm ? Number(flags.bpm) : start.bpm ?? undefined, windowMs: 10 * 60 * 1000 });
  for (const h of hits) coach.hit({ ...h, source: h.source === "serial" ? "serial" : "replay" });
  const snap = coach.snapshot(hits.at(-1)!.t);
  const mins = (hits.at(-1)!.t - hits[0]!.t) / 60000;
  console.log(`${hits.length} hits over ${mins.toFixed(1)} min${snap.bpm ? ` at ${snap.bpm.value} BPM (${snap.bpm.source})` : ""}.`);
  if (snap.timing) console.log(`Timing: mean offset ${Math.round(snap.timing.meanOffsetMs)} ms, spread ±${Math.round(snap.timing.jitterMs)} ms${snap.timing.swingPercent ? `, swing ${snap.timing.swingPercent}%` : ""}.`);
  if (snap.dynamics) console.log(`Velocity: ${Math.round(snap.dynamics.mean)} ± ${Math.round(snap.dynamics.spread)}${snap.dynamics.allSame ? " (fixed velocity?)" : ""}.`);
  for (const t of coach.tips(hits.at(-1)!.t)) printTip(t);
  if (flags.llm) {
    try {
      const r = await llmReview(coach, snap, mins);
      console.log(`\n${r.summary}\n\nStrengths:\n${r.strengths.map((x) => `  ✓ ${x}`).join("\n")}\nWork on:\n${r.workOn.map((x) => `  → ${x}`).join("\n")}\nNext session:\n${r.nextSessionPlan.map((x, i) => `  ${i + 1}. ${x}`).join("\n")}`);
    } catch (e) {
      die(describeApiError(e));
    }
  }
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
if (flags.help || !cmd || cmd === "help") {
  console.log(HELP);
  process.exit(0);
}

const commands: Record<string, () => Promise<void> | void> = {
  doctor: cmdDoctor,
  status: cmdStatus,
  ls: () => cmdLs(rest[0]),
  show: () => cmdShow(rest[0]),
  snapshot: cmdSnapshot,
  history: cmdHistory,
  generate: () => cmdGenerate(rest.join(" ") || undefined),
  audition: () => cmdAudition(rest[0]),
  coach: cmdCoach,
  review: () => cmdReview(rest[0]),
  config: () => cmdConfig(rest),
};

const run = commands[cmd];
if (!run) die(`unknown command "${cmd}"; try 404-agent help`);
try {
  await run();
} catch (e) {
  if (e instanceof WriteRefused) die(e.message);
  die(e instanceof Error ? e.message : String(e));
}
