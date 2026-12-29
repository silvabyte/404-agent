/**
 * A live connection to one SP-404MKII: it owns the serial link and the USB MIDI port, turns
 * what the unit does into a sequenced event timeline, and offers the actions a connected
 * agent can take (play pads, play patterns, send MIDI, read and write project files).
 *
 * It has no opinions about what the agent should do with any of this. Coaching, jamming,
 * teaching and automation are all things a connected agent does with the same primitives.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PadHit, Sp404Client } from "../device/client";
import type { FakeSp404 } from "../device/fake";
import { grooveReport, timing, transcribe, type GrooveReport, type Reference } from "../analysis/groove";
import { compareToTarget, type DrillReport } from "../analysis/drill";
import { patternToSteps } from "../formats/steps";
import { patternToSmf } from "../formats/smf";
import { BANKS, padLabel, parsePadLabel, patternFileName, projectDir } from "../formats/pads";
import { serializePattern, type Pattern } from "../formats/pattern";
import { audition, auditionLength, type ClickOptions } from "../midi/audition";
import type { MidiPort } from "../midi/io";
import { noteToPad, padToNote } from "../midi/map";
import { MidiParser, noteOff, noteOn } from "../midi/parse";
import { EventLog, type LiveEvent } from "./events";
import { History, type ChangeInfo } from "../history/history";
import { fileKey, fxKey, padKey, projectKey, smpPath } from "../history/keys";
import { FX_CC, FX_TARGETS, UnitStore, smpChannels, type FxState, type FxTarget } from "../history/unit";
import { buildChain, type Chain } from "../formats/chain";
import { blockName, describeBlock, isEmpty, newSampleBlock, planEdit, type PadEdit } from "../formats/padblock";
import { planSettings, type SettingsEdit } from "../formats/project";
import { GLOBAL_TARGET } from "../protocol/control";
import { assertWritable, normalizeToolPath } from "../device/safety";
import { frames as pcmFrames, pcmToSmp, type Pcm } from "../audio/pcm";
import { DeviceUnavailable, loadProject, openDevice, openMidiPort, type Device, type DeviceOptions, type ProjectContext } from "./device";

export interface SessionOptions extends DeviceOptions {
  /** Where local files (captures, exported patterns) go. */
  patternsDir: () => string;
  /** With fake: simulate someone playing. */
  fakePlay?: boolean;
  /** Git repo holding the change history (undo/redo). */
  historyDir: () => string;
}

export type MidiOut =
  | { type: "note_on"; channel: number; note: number; velocity: number }
  | { type: "note_off"; channel: number; note: number }
  | { type: "cc"; channel: number; controller: number; value: number }
  | { type: "program_change"; channel: number; program: number }
  | { type: "start" | "stop" | "continue" };

export function encodeMidi(m: MidiOut): Uint8Array {
  const ch = "channel" in m ? m.channel : 1;
  if (ch < 1 || ch > 16) throw new RangeError(`MIDI channel must be 1-16, got ${ch}`);
  const b7 = (v: number, what: string) => {
    if (!Number.isInteger(v) || v < 0 || v > 127) throw new RangeError(`${what} must be 0-127, got ${v}`);
    return v;
  };
  switch (m.type) {
    case "note_on": return noteOn(ch, b7(m.note, "note"), b7(m.velocity, "velocity"));
    case "note_off": return noteOff(ch, b7(m.note, "note"));
    case "cc": return Uint8Array.from([0xb0 | (ch - 1), b7(m.controller, "controller"), b7(m.value, "value")]);
    case "program_change": return Uint8Array.from([0xc0 | (ch - 1), b7(m.program, "program")]);
    case "start": return Uint8Array.of(0xfa);
    case "stop": return Uint8Array.of(0xfc);
    case "continue": return Uint8Array.of(0xfb);
  }
}

/** When this server played something, and at what tempo. Times are ms epoch. */
interface PlayedGrid { bpm: number; fromMs: number; stepZeroMs: number; toMs: number; click: boolean; against: "the click" | "the demo" }

export class LiveSession {
  readonly events = new EventLog();
  private device: Device | null = null;
  private midi: MidiPort | null = null;
  private fakeUnit: FakeSp404 | null = null;
  private lastAttempt = 0;
  private connecting: Promise<void> | null = null;
  private clockTicks: number[] = [];
  private clockStart: number | undefined;
  private lastSel: { project: number; bank: number } | null = null;
  private playback: { abort: AbortController; done: Promise<void>; what: string; grid: PlayedGrid } | null = null;
  /** The beat grid of the last thing this server played (a demo or a click), for timing takes against it. */
  private played: PlayedGrid | null = null;
  /** Changes (or undo/redo) under way. */
  private changing = 0;
  project: ProjectContext | null = null;
  /** Effect values set through this server (the unit can't be asked for them). */
  fx: Record<string, FxState> = {};
  readonly history: History;
  private store: UnitStore;

  constructor(readonly opts: SessionOptions) {
    this.store = new UnitStore({ requireClient: () => this.requireClient(), fx: this.fx, sendCc: (ch, cc, v) => this.sendCc(ch, cc, v), onPad: (p, b) => this.notePad(p, b.pad, blockName(b)) });
    this.history = new History(opts.historyDir(), this.store);
    // Remember effect values from earlier sessions, so undo can still put them back.
    const fxDir = join(this.history.dir, "fx");
    if (existsSync(fxDir)) for (const f of readdirSync(fxDir)) if (f.endsWith(".json")) try { this.fx[f.slice(0, -5)] = JSON.parse(readFileSync(join(fxDir, f), "utf8")); } catch {}
  }

  get client(): Sp404Client | null { return this.device?.client ?? null; }
  get fake(): FakeSp404 | null { return this.device?.fake ?? null; }
  get firmware() { return this.device?.firmware ?? (this.opts.firmware === "auto" ? "unknown" : this.opts.firmware); }
  get padNames(): string[] { return this.project?.padNames ?? new Array(160).fill(""); }

  padName(pad: number): string { return this.padNames[pad]?.trim() ?? ""; }

  /** Settles once the first connection attempt (from start) is over. Tools wait for it. */
  ready: Promise<void> = Promise.resolve();

  /** Connect to whatever is there. Never throws for a missing unit: the session stays up and retries on use. */
  start(): Promise<void> {
    this.ready = (async () => {
      await this.connect();
      if (this.fake && this.opts.fakePlay) this.fake.startPlayer();
    })();
    return this.ready;
  }

  private connect(): Promise<void> {
    this.connecting ??= this.doConnect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    this.lastAttempt = Date.now();
    const log = this.opts.log ?? (() => {});
    if (!this.client) {
      const old = this.device;
      try {
        this.device = await openDevice({ ...this.opts, serial: "optional", log }, this.fakeUnit ?? undefined);
        this.fakeUnit = this.device.fake;
        await old?.close();
      } catch (e) {
        log(`(${(e as Error).message})`);
      }
      const c: Sp404Client | null = this.device?.client ?? null;
      if (c) {
        c.onStatus((s) => {
          if (!this.lastSel || s.project !== this.lastSel.project || s.bank !== this.lastSel.bank) {
            const projectChanged = this.lastSel?.project !== s.project;
            this.lastSel = { project: s.project, bank: s.bank };
            const pad = s.bank * 16 + s.pad;
            this.events.push({ type: "selection", project: s.project + 1, bank: BANKS[s.bank] ?? "?", pad: padLabel(pad), name: this.padName(pad) });
            if (projectChanged) void this.refreshProject(s.project + 1);
          }
        });
        c.onHit((h) => { if (!this.midi) this.pushHit(h); });
        c.onDeviceError((code) => this.events.push({ type: "device-error", code }));
        c.setPollInterval(this.midi ? 500 : 100);
        c.start();
        this.events.push({ type: "connection", state: "serial-connected", detail: this.device!.serialPath ?? undefined });
      }
    }
    if (!this.midi) {
      this.midi = openMidiPort({ midi: this.opts.midi, log }, this.fake);
      if (this.midi) {
        const parser = new MidiParser();
        this.midi.onMessage((b) => {
          const now = Date.now();
          for (const ev of parser.push(b)) this.onMidi(ev, now);
        });
        this.client?.setPollInterval(500);
        this.events.push({ type: "connection", state: "midi-connected", detail: this.midi.name });
      }
    }
  }

  private onMidi(ev: ReturnType<MidiParser["push"]>[number], now: number) {
    const map = this.opts.midiMap;
    switch (ev.type) {
      case "noteon": {
        const p = noteToPad(ev.channel, ev.note, map);
        if (p?.kind === "pad") this.pushHit({ t: now, pad: p.pad, velocity: ev.velocity, source: this.fake ? "fake" : "midi" });
        else if (p?.kind === "chromatic") this.events.push({ type: "midi", kind: "chromatic", channel: ev.channel, semitone: p.semitone, velocity: ev.velocity }, now);
        return;
      }
      case "cc": this.events.push({ type: "midi", kind: "cc", channel: ev.channel, controller: ev.controller, value: ev.value }, now); return;
      case "pc": this.events.push({ type: "midi", kind: "program", channel: ev.channel, program: ev.program }, now); return;
      case "clock":
        this.clockTicks.push(now);
        if (this.clockTicks.length > 97) this.clockTicks.shift();
        return;
      case "start": this.clockStart = now; this.clockTicks = []; this.events.push({ type: "transport", kind: "start" }, now); return;
      case "continue": this.events.push({ type: "transport", kind: "continue" }, now); return;
      case "stop": this.events.push({ type: "transport", kind: "stop" }, now); return;
    }
  }

  private pushHit(h: PadHit) {
    this.events.push({ type: "pad", pad: padLabel(h.pad), name: this.padName(h.pad), velocity: h.velocity, source: h.source === "replay" ? "midi" : h.source }, h.t);
  }

  /** Pad names read live from the unit; PADCONF.BIN only catches up when the unit saves it. */
  private livePadNames = new Map<string, string>();

  private notePad(project1: number, pad: number, name: string) {
    this.livePadNames.set(`${project1}:${pad}`, name);
    if (this.project?.project === project1) this.project.padNames[pad] = name;
  }

  /** Overlay live pad names onto names from PADCONF.BIN. */
  livePadNamesFor(project1: number, fromFile: string[]): string[] {
    return fromFile.map((n, pad) => this.livePadNames.get(`${project1}:${pad}`) ?? n);
  }

  private async refreshProject(project1: number) {
    if (!this.client) return;
    try {
      const p = await loadProject(this.client, project1, 0);
      p.padNames = this.livePadNamesFor(project1, p.padNames);
      // Tempo and name live: the settings reply is current, PADCONF.BIN can lag.
      const s = await this.client.projectSettings(project1).catch(() => null);
      if (s) Object.assign(p, { tempo: s.tempo, name: s.name || p.name });
      this.project = p;
    } catch (e) {
      this.opts.log?.(`(could not read project ${project1}: ${(e as Error).message})`);
    }
  }

  /** Reconnect if something is missing (unit plugged in later), at most every 2 s. */
  async ensure(): Promise<void> {
    this.refreshSimulated();
    if (this.client && this.midi) return;
    if (Date.now() - this.lastAttempt < 2000) return this.connecting ?? undefined;
    await this.connect();
  }

  requireClient(): Sp404Client {
    if (this.client) return this.client;
    throw new DeviceUnavailable(
      this.opts.fake ? "simulated unit not connected" : "the SP-404MKII isn't connected. Ask the person to plug it in with USB-C (no hub), power it on, and run `404-agent doctor`.",
    );
  }

  requireMidi(): MidiPort {
    if (this.midi) return this.midi;
    throw new DeviceUnavailable("the unit's USB MIDI port isn't open. Check that `amidi -l` lists the SP-404MKII and no other program is using it.");
  }

  /** Tempo from MIDI clock, if the unit has sent clock in the last second. */
  clockBpm(): number | undefined {
    const ticks = this.clockTicks;
    if (ticks.length < 25 || Date.now() - ticks.at(-1)! > 1000) return undefined;
    const bpm = 60000 / (((ticks.at(-1)! - ticks[0]!) / (ticks.length - 1)) * 24);
    return bpm > 30 && bpm < 300 ? bpm : undefined;
  }

  async status() {
    await this.ensure();
    let unit: unknown = null;
    if (this.client) {
      try {
        const s = await this.client.status();
        const pad = s.bank * 16 + s.pad;
        unit = { project: s.project + 1, bank: BANKS[s.bank], selectedPad: padLabel(pad), selectedPadName: this.padName(pad), sounding: s.position !== null, onMenuScreen: s.workingMode !== 0 };
        if (!this.project || this.project.project !== s.project + 1) await this.refreshProject(s.project + 1);
      } catch (e) {
        unit = { error: (e as Error).message };
      }
    }
    return {
      connection: {
        serial: this.device?.serialPath ?? null,
        midi: this.midi?.name ?? null,
        simulated: !!this.opts.fake,
      },
      firmware: this.firmware,
      unit,
      project: this.project && { number: this.project.project, name: this.project.name, tempo: this.project.tempo, nonStockData: this.project.nonStock },
      tempoFromClock: this.clockBpm() ?? null,
      history: {
        ...(({ undoDepth, redoDepth }) => ({ undoDepth, redoDepth }))(this.history.stacks(0)),
        lastChange: this.history.stacks(1).undo[0]?.label ?? null,
        dir: this.history.dir,
        note: "Every change to the unit is committed to this git history; undo/redo put it back. Firmware and bootloader files are never written.",
      },
      playback: this.playback?.what ?? null,
      eventCursor: this.events.cursor,
    };
  }

  /** Pad hits from the last `seconds`, as analysis input. */
  hits(seconds: number): PadHit[] {
    const from = Date.now() - seconds * 1000;
    return this.events.window(from, ["pad"]).map((e) => {
      const p = e as Extract<LiveEvent, { type: "pad" }>;
      return { t: p.t, pad: parsePadLabel(p.pad), velocity: p.velocity, source: p.source };
    });
  }

  /**
   * The take to measure and a known beat grid for it, if there is one: MIDI clock with a start, or
   * what this server last played at the same tempo. Then timing is absolute, not just against the
   * person's own average. A take played to a click is cut to the click's span (count-in and any
   * hits after it left out); along with a demo, most hits must fall while it played.
   */
  take(seconds: number, bpm?: number): { hits: PadHit[]; ref: Reference | null; outside: number } {
    const hits = this.hits(seconds);
    const none = { hits, ref: null, outside: 0 };
    const clock = this.clockBpm();
    if (clock && this.clockStart !== undefined && !bpm) return { hits, ref: { bpm: clock, startMs: this.clockStart, against: "MIDI clock" }, outside: 0 };
    const g = this.played;
    if (!g || !hits.length || (bpm && Math.abs(bpm - g.bpm) > 0.5)) return none;
    // Half a beat of slack either side: an early first hit, a late last one.
    const half = 30000 / g.bpm;
    const inside = hits.filter((h) => h.t >= g.stepZeroMs - half && h.t <= g.toMs + half);
    const ref: Reference = { bpm: g.bpm, startMs: g.stepZeroMs, against: g.against };
    if (g.click) return inside.length >= 4 && inside.length >= hits.length * 0.25 ? { hits: inside, ref, outside: hits.length - inside.length } : none;
    return inside.length >= hits.length * 0.8 ? { hits, ref, outside: 0 } : none;
  }

  analyze(seconds = 16, bpm?: number): GrooveReport & { hitsOutsideTheClick?: number } {
    const { hits, ref, outside } = this.take(seconds, bpm);
    const r = grooveReport(hits, { padNames: this.padNames, bpm, ...(ref ? { reference: ref } : { clockBpm: this.clockBpm() }) });
    return outside ? { ...r, hitsOutsideTheClick: outside } : r;
  }

  /**
   * Compare the last `seconds` of playing with a target pattern (a practice drill). Tempo: what
   * this server played along with it, else the one given, else MIDI clock, else the project's.
   */
  compare(seconds: number, target: Pattern, bpm?: number): DrillReport & { tempoSource: string; hitsOutsideTheClick?: number } {
    const { hits, ref, outside } = this.take(seconds, bpm);
    const clock = bpm || ref ? undefined : this.clockBpm();
    const tempo = ref?.bpm ?? bpm ?? clock ?? this.project?.tempo;
    if (!tempo) throw new Error("tempo unknown: pass bpm");
    const { notes, bars, beatsPerBar } = patternToSteps(target);
    const report = compareToTarget(hits, { notes: notes.map((n) => ({ step: n.step, pad: parsePadLabel(n.pad), velocity: n.velocity })), steps: bars * beatsPerBar * 4, stepsPerBar: beatsPerBar * 4 }, tempo, {
      reference: ref ?? undefined,
      padNames: this.padNames,
    });
    const source = ref ? (ref.against === "MIDI clock" ? "clock" : "playback") : bpm ? "given" : clock ? "clock" : "project";
    return { tempoSource: source, ...(outside ? { hitsOutsideTheClick: outside } : {}), ...report };
  }

  /** Quantise the last `seconds` of playing into a pattern and save it locally as .BIN + .mid. */
  capture(seconds = 16, bpm?: number, bars = 0, name?: string): { pattern: Pattern; bpm: number; files: { bin: string; mid: string } } {
    const { hits, ref } = this.take(seconds, bpm);
    const report = grooveReport(hits, { bpm, ...(ref ? { reference: ref } : { clockBpm: this.clockBpm() }) });
    if (!report.tempo || hits.length < 6) throw new Error(`not enough to capture: ${hits.length} hit(s) in the last ${seconds} s${report.tempo ? "" : ". Pass bpm"}`);
    // A reference's exact tempo, so its grid doesn't drift over a long take.
    const bpmUsed = ref?.bpm ?? report.tempo.bpm;
    const t = timing(hits, bpmUsed, ref?.startMs)!;
    const pattern = transcribe(hits, bpmUsed, t.phase, bars, ref?.startMs ?? this.clockStart ?? hits[0]!.t);
    const files = this.savePattern(pattern, report.tempo.bpm, name ?? `capture-${stamp()}`);
    return { pattern, bpm: report.tempo.bpm, files };
  }

  savePattern(p: Pattern, bpm: number, name: string): { bin: string; mid: string } {
    const safe = basename(name).replace(/[^\w.-]+/g, "_").replace(/\.(BIN|mid)$/i, "") || `pattern-${stamp()}`;
    const dir = this.opts.patternsDir();
    const bin = join(dir, `${safe}.BIN`), mid = join(dir, `${safe}.mid`);
    writeFileSync(bin, serializePattern(p));
    writeFileSync(mid, patternToSmf(p, bpm));
    return { bin, mid };
  }

  /** Play pads on the unit now (or `atMs` from now), over USB MIDI. */
  async trigger(hits: Array<{ pad: string; velocity?: number; atMs?: number }>): Promise<number> {
    await this.ensure();
    const port = this.requireMidi();
    const parsed = hits.map((h) => ({ pad: parsePadLabel(h.pad), velocity: Math.max(1, Math.min(127, Math.round(h.velocity ?? 100))), atMs: Math.max(0, h.atMs ?? 0) }));
    this.events.push({ type: "agent", action: "trigger", detail: hits.map((h) => h.pad) });
    const t0 = Date.now();
    for (const h of parsed.sort((a, b) => a.atMs - b.atMs)) {
      const wait = t0 + h.atMs - Date.now();
      if (wait > 1) await Bun.sleep(wait);
      const [ch, note] = padToNote(h.pad, this.opts.midiMap);
      port.send(noteOn(ch, note, h.velocity));
      setTimeout(() => port.send(noteOff(ch, note)), 80);
    }
    return parsed.length;
  }

  /** Start playing a pattern on the unit in the background. Replaces whatever is playing. */
  play(p: Pattern, bpm: number, loops: number, what: string, click: Omit<ClickOptions, "onStart"> = {}): Promise<{ countInMs: number; totalMs: number }> {
    // One at a time: two plays at once could both stop the old one and leave one unstoppable.
    const run = this.playQueue.then(() => this.startPlaying(p, bpm, loops, what, click));
    this.playQueue = run.catch(() => {});
    return run;
  }

  private playQueue: Promise<unknown> = Promise.resolve();

  private async startPlaying(p: Pattern, bpm: number, loops: number, what: string, click: Omit<ClickOptions, "onStart">): Promise<{ countInMs: number; totalMs: number }> {
    await this.ensure();
    const port = this.requireMidi();
    await this.stop();
    const abort = new AbortController();
    const len = auditionLength(p, bpm, loops, click.clickPad === undefined ? 0 : click.countIn);
    const grid: PlayedGrid = { bpm, fromMs: Date.now(), stepZeroMs: Date.now() + len.countInMs, toMs: Date.now() + len.totalMs, click: click.clickPad !== undefined,
      // What the person hears through the take: the click, or the pattern itself after a count-in.
      against: click.clickPad !== undefined && (click.muted || click.click) ? "the click" : "the demo" };
    this.played = grid;
    const done = audition(port, p, bpm, loops, this.opts.midiMap, abort.signal, {
      ...click,
      onStart: (stepZeroMs) => { grid.stepZeroMs = stepZeroMs; grid.fromMs = stepZeroMs - len.countInMs; grid.toMs = grid.fromMs + len.totalMs; },
    })
      .catch((e) => this.opts.log?.(`(playback failed: ${(e as Error).message})`))
      .finally(() => {
        if (this.playback?.abort === abort) {
          this.playback = null;
          this.events.push({ type: "agent", action: "playback-ended", detail: what });
        }
      });
    this.playback = { abort, done, what, grid };
    this.events.push({ type: "agent", action: "playback-started", detail: { what, bpm, loops, ...click } });
    return len;
  }

  /** A click take from play_pattern that is still going, if there is one. */
  clickUnderWay(): { fromMs: number; toMs: number; bpm: number } | null {
    const g = this.playback?.grid;
    return g && g.click && Date.now() < g.toMs ? { fromMs: g.fromMs, toMs: g.toMs, bpm: g.bpm } : null;
  }

  /** Whether play_pattern is still playing. */
  get playing(): boolean { return this.playback !== null; }

  /** Resolves when the current playback ends (or at once if nothing plays). */
  async finished(): Promise<void> { await this.playback?.done; }

  async stop(): Promise<boolean> {
    const pb = this.playback;
    if (!pb) return false;
    this.playback = null;
    pb.abort.abort();
    await pb.done;
    // Stopped early: the grid only holds up to here.
    pb.grid.toMs = Math.min(pb.grid.toMs, Date.now());
    this.events.push({ type: "agent", action: "playback-stopped", detail: pb.what });
    return true;
  }

  async sendMidi(msgs: MidiOut[]): Promise<number> {
    await this.ensure();
    const port = this.requireMidi();
    const bytes = msgs.map(encodeMidi);
    for (const b of bytes) port.send(b);
    this.events.push({ type: "agent", action: "midi", detail: msgs });
    return bytes.length;
  }

  async selectProject(project1: number): Promise<void> {
    await this.ensure();
    projectDir(project1);
    await this.requireClient().selectProject(project1);
    this.events.push({ type: "agent", action: "select-project", detail: project1 });
    await this.refreshProject(project1);
  }

  // ---------------------------------------------------------------- changes (all versioned)

  private async sendCc(channel: number, controller: number, value: number): Promise<void> {
    await this.ensure();
    this.requireMidi().send(encodeMidi({ type: "cc", channel, controller, value }));
  }

  /** Pick up what another --fake process saved. Never fails a call. */
  private refreshSimulated() {
    // Not in the middle of a change: it would apply to a unit it didn't read.
    if (this.changing) return;
    try {
      this.device?.refresh();
    } catch (e) {
      this.opts.log?.(`(could not reload the simulated unit: ${(e as Error).message})`);
    }
  }

  /** Save the simulated unit if it's kept between runs. Never fails a change. */
  private persist() {
    try {
      this.device?.persist();
    } catch (e) {
      this.opts.log?.(`(could not save the simulated unit: ${(e as Error).message})`);
    }
  }

  /** Run a change under version control and log it on the timeline. */
  private async change<R>(label: string, keys: string[], apply: () => Promise<R>): Promise<{ result: R; change: ChangeInfo }> {
    await this.ensure();
    this.changing++;
    const r = await this.history.change(label, keys, apply).finally(() => { this.changing--; this.persist(); });
    this.events.push({ type: "agent", action: "change", detail: { id: r.change.id, label, commit: r.change.commit } });
    if (this.project && keys.some((k) => k.includes(`PROJECT_${String(this.project!.project).padStart(2, "0")}`))) await this.refreshProject(this.project.project);
    return r;
  }

  /** A note for the agent when DOOM OS might keep its own copy of what was changed. */
  private doomNote(what: string): string[] {
    return this.firmware === "doomos" ? [`DOOM OS keeps its own data alongside ${what}, and writing them from outside hasn't been tested. Ask the person to check the unit; undo if it's wrong.`] : [];
  }

  async writePattern(project1: number, slot: number, p: Pattern) {
    const path = `${projectDir(project1)}/PTN/${patternFileName(slot)}`;
    const data = serializePattern(p);
    const r = await this.change(`write pattern ${padLabel(slot)} in project ${project1}`, [fileKey(path)], () => this.requireClient().writePatternLive(project1, path, data));
    return { path, change: r.change, notes: this.doomNote("patterns") };
  }

  async deletePattern(project1: number, slot: number) {
    const path = `${projectDir(project1)}/PTN/${patternFileName(slot)}`;
    const r = await this.change(`delete pattern ${padLabel(slot)} in project ${project1}`, [fileKey(path)], async () => {
      const c = this.requireClient();
      if (!(await c.stat(path))) throw new Error(`project ${project1} has no pattern ${padLabel(slot)}`);
      await c.withReload(project1, () => c.deleteFile(path));
    });
    return { path, change: r.change };
  }

  async writeChain(project1: number, index: number, chain: Chain) {
    if (!(index >= 0 && index <= 15)) throw new RangeError("chain must be 1-16");
    const path = `${projectDir(project1)}/PTN/PATTERNCHAIN_${String(index).padStart(2, "0")}.CHN`;
    const data = new TextEncoder().encode(buildChain(chain));
    const r = await this.change(`write chain ${index + 1} in project ${project1}`, [fileKey(path)], () => this.requireClient().writePatternLive(project1, path, data));
    return { path, change: r.change };
  }

  /** Write any file on the unit (firmware/bootloader files excepted). */
  async writeFile(path: string, data: Uint8Array) {
    const p = normalizeToolPath(path);
    assertWritable(p);
    const r = await this.change(`write ${p}`, [fileKey(p)], () => this.store.write([{ key: fileKey(p), data }]));
    return { path: p, bytes: data.length, change: r.change, warnings: r.result };
  }

  async deleteFile(path: string) {
    const p = normalizeToolPath(path);
    assertWritable(p);
    const r = await this.change(`delete ${p}`, [fileKey(p)], async () => {
      const st = await this.requireClient().stat(p);
      if (!st) throw new Error(`no such file: ${p}`);
      if (st.isDir) throw new Error(`${p} is a directory`);
      return this.store.write([{ key: fileKey(p), data: null }]);
    });
    return { path: p, change: r.change };
  }

  /** Copy a local audio file into SD:IMPORT, where the unit's own IMPORT browser finds it. */
  async importAudio(localPath: string, name?: string) {
    const target = `SD:IMPORT/${basename(name ?? localPath)}`;
    const r = await this.writeFile(target, readFileSync(localPath));
    return { wrote: target, change: r.change };
  }

  /** Put audio onto a pad (in the given or current project), replacing what's there. */
  async loadSample(project1: number, pad: number, pcm: Pcm, o: { name: string; bpm?: number; edit?: PadEdit; source: string }) {
    const r = await this.loadSamples(project1, [{ pad, pcm, ...o }], `load ${o.source} onto pad ${padLabel(pad)} in project ${project1}`);
    return { ...r.pads[0]!, change: r.change };
  }

  /** Put several sounds onto pads as one change (one undo puts them all back). */
  async loadSamples(project1: number, items: Array<{ pad: number; pcm: Pcm; name: string; bpm?: number; edit?: PadEdit; source: string }>, label?: string) {
    if (!items.length) throw new Error("nothing to load");
    const pads = items.map((i) => i.pad);
    const twice = pads.find((p, i) => pads.indexOf(p) !== i);
    if (twice !== undefined) throw new Error(`pad ${padLabel(twice)} is listed twice`);
    const keys = items.flatMap((i) => [fileKey(smpPath(project1, i.pad)), padKey(project1, i.pad)]);
    const r = await this.change(label ?? `load ${items.length} sounds onto ${items.map((i) => padLabel(i.pad)).join(", ")} in project ${project1}`, keys, async () => {
      const c = this.requireClient();
      return c.inProject(project1, async () => {
        const out = [];
        for (const o of items) {
          const path = smpPath(project1, o.pad);
          const smp = pcmToSmp(o.pcm);
          const before = await c.readPad(o.pad);
          // Keep the pad's settings when replacing a sample; start fresh on an empty pad.
          const block = newSampleBlock(o.pad, smp.length, o.name, { bpm: o.bpm, keep: isEmpty(before) ? undefined : before });
          let after = await c.loadSample(o.pad, path, smp, block);
          if (o.edit && Object.keys(o.edit).length) {
            const plan = planEdit(after, o.edit, o.pcm.channels);
            if (plan.params.length) await c.setParams(o.pad, plan.params);
            if (plan.name !== undefined) await c.setPadName(o.pad, plan.name);
            after = await c.readPad(o.pad);
          }
          out.push({ pad: padLabel(o.pad), project: project1, seconds: Math.round((pcmFrames(o.pcm) / 48000) * 1000) / 1000, channels: o.pcm.channels, settings: describeBlock(after, o.pcm.channels) });
        }
        return out;
      });
    });
    return { pads: r.result, change: r.change };
  }

  async readPad(project1: number, pad: number) {
    await this.ensure();
    const c = this.requireClient();
    return c.inProject(project1, async () => {
      const b = await c.readPad(pad);
      return { pad: padLabel(pad), project: project1, ...describeBlock(b, isEmpty(b) ? null : await smpChannels(c, smpPath(project1, pad))) };
    });
  }

  async editPad(project1: number, pad: number, edit: PadEdit) {
    if (!Object.keys(edit).length) throw new Error("nothing to change");
    const r = await this.change(`set ${Object.keys(edit).join(", ")} on pad ${padLabel(pad)} in project ${project1}`, [padKey(project1, pad)], async () => {
      const c = this.requireClient();
      return c.inProject(project1, async () => {
        const cur = await c.readPad(pad);
        if (isEmpty(cur) && Object.keys(edit).some((k) => k !== "name")) throw new Error(`pad ${padLabel(pad)} is empty: load a sample onto it first`);
        const ch = (await smpChannels(c, smpPath(project1, pad))) ?? 2;
        const plan = planEdit(cur, edit, ch);
        if (plan.params.length) await c.setParams(pad, plan.params);
        if (plan.name !== undefined) await c.setPadName(pad, plan.name);
        return describeBlock(await c.readPad(pad), ch);
      });
    });
    return { pad: padLabel(pad), project: project1, settings: r.result, change: r.change };
  }

  /** Truncate / normalize / emphasis (the unit rewrites the sample) or delete the pad's sample. */
  async padOperation(project1: number, pad: number, op: "truncate" | "normalize" | "emphasis" | "delete") {
    const r = await this.change(`${op} pad ${padLabel(pad)} in project ${project1}`, [fileKey(smpPath(project1, pad)), padKey(project1, pad)], async () => {
      const c = this.requireClient();
      return c.inProject(project1, async () => {
        if (op === "delete") await c.deletePadSample(pad);
        else await c.padOperation(op, pad);
        const b = await c.readPad(pad);
        return describeBlock(b, isEmpty(b) ? null : await smpChannels(c, smpPath(project1, pad)));
      });
    });
    return { pad: padLabel(pad), project: project1, op, settings: r.result, change: r.change };
  }

  async movePad(project1: number, src: number, dst: number, mode: "overwrite" | "exchange") {
    const keys = [src, dst].flatMap((p) => [fileKey(smpPath(project1, p)), padKey(project1, p)]);
    const r = await this.change(`${mode === "exchange" ? "swap" : "move"} pad ${padLabel(src)} ${mode === "exchange" ? "with" : "to"} ${padLabel(dst)} in project ${project1}`, keys, async () => {
      const c = this.requireClient();
      await c.inProject(project1, () => c.movePad(src, dst, mode));
    });
    return { project: project1, src: padLabel(src), dst: padLabel(dst), mode, change: r.change };
  }

  async projectSettings(project1: number) {
    await this.ensure();
    return this.requireClient().projectSettings(project1);
  }

  async editProject(project1: number, edit: SettingsEdit) {
    const r = await this.change(`set ${Object.keys(edit).join(", ")} on project ${project1}`, [projectKey(project1)], async () => {
      const c = this.requireClient();
      return c.inProject(project1, async () => {
        const plan = planSettings(await c.projectSettings(project1), edit);
        if (plan.params.length) await c.setParams(GLOBAL_TARGET, plan.params);
        if (plan.name !== undefined) await c.setProjectName(project1, plan.name);
        return c.projectSettings(project1);
      });
    });
    return { settings: r.result, change: r.change };
  }

  /** Change an effect over MIDI CC (BUS 1-4 or INPUT). Versioned with the values we set. */
  async setEffect(target: FxTarget, e: { effect?: number; on?: boolean; ctrl?: Record<string, number> }) {
    const ch = FX_TARGETS[target];
    const r = await this.change(`set ${target} effect ${JSON.stringify(e)}`, [fxKey(target)], async () => {
      this.requireMidi();
      const next: FxState = { ...this.fx[target], ctrl: { ...this.fx[target]?.ctrl } };
      if (e.effect !== undefined) { await this.sendCc(ch, FX_CC.effect, e.effect); next.effect = e.effect; }
      if (e.on !== undefined) { await this.sendCc(ch, FX_CC.switch, e.on ? 127 : 0); next.on = e.on; }
      for (const [k, v] of Object.entries(e.ctrl ?? {})) {
        if (!FX_CC.ctrl[k]) throw new RangeError(`ctrl must be 1-6, got ${k}`);
        await this.sendCc(ch, FX_CC.ctrl[k]!, v);
        next.ctrl![k] = v;
      }
      if (!Object.keys(next.ctrl!).length) delete next.ctrl;
      this.fx[target] = next;
      return next;
    });
    return { target, midiChannel: ch, known: r.result, change: r.change };
  }

  async undo(steps = 1) {
    await this.ensure();
    this.changing++;
    const r = await this.history.undo(steps).finally(() => { this.changing--; this.persist(); });
    if (r.length) this.events.push({ type: "agent", action: "undo", detail: r.map((x) => ({ id: x.id, label: x.label })) });
    if (this.project) await this.refreshProject(this.project.project);
    return r;
  }

  async redo(steps = 1) {
    await this.ensure();
    this.changing++;
    const r = await this.history.redo(steps).finally(() => { this.changing--; this.persist(); });
    if (r.length) this.events.push({ type: "agent", action: "redo", detail: r.map((x) => ({ id: x.id, label: x.label })) });
    if (this.project) await this.refreshProject(this.project.project);
    return r;
  }

  async close(): Promise<void> {
    this.fake?.stopPlayer();
    await this.stop();
    await this.midi?.close();
    this.midi = null;
    await this.device?.close();
    this.device = null;
  }
}

export const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
