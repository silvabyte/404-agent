/**
 * A live connection to one SP-404MKII: it owns the serial link and the USB MIDI port, turns
 * what the unit does into a sequenced event timeline, and offers the actions a connected
 * agent can take (play pads, play patterns, send MIDI, read and write project files).
 *
 * It has no opinions about what the agent should do with any of this. Coaching, jamming,
 * teaching and automation are all things a connected agent does with the same primitives.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PadHit, Sp404Client } from "../device/client";
import type { FakeSp404 } from "../device/fake";
import { grooveReport, timing, transcribe, type GrooveReport } from "../analysis/groove";
import { patternToSmf } from "../formats/smf";
import { BANKS, padLabel, parsePadLabel, patternFileName, projectDir } from "../formats/pads";
import { serializePattern, type Pattern } from "../formats/pattern";
import { audition } from "../midi/audition";
import type { MidiPort } from "../midi/io";
import { noteToPad, padToNote } from "../midi/map";
import { MidiParser, noteOff, noteOn } from "../midi/parse";
import { EventLog, type LiveEvent } from "./events";
import { DeviceUnavailable, loadProject, openDevice, openMidiPort, type Device, type DeviceOptions, type ProjectContext } from "./device";

export interface SessionOptions extends DeviceOptions {
  /** Where local files (captures, exported patterns) go. */
  patternsDir: () => string;
  /** With fake: simulate someone playing. */
  fakePlay?: boolean;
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
  private playback: { abort: AbortController; done: Promise<void>; what: string } | null = null;
  project: ProjectContext | null = null;

  constructor(readonly opts: SessionOptions) {}

  get client(): Sp404Client | null { return this.device?.client ?? null; }
  get fake(): FakeSp404 | null { return this.device?.fake ?? null; }
  get firmware() { return this.device?.firmware ?? (this.opts.firmware === "auto" ? "unknown" : this.opts.firmware); }
  get padNames(): string[] { return this.project?.padNames ?? new Array(160).fill(""); }

  padName(pad: number): string { return this.padNames[pad]?.trim() ?? ""; }

  /** Connect to whatever is there. Never throws for a missing unit: the session stays up and retries on use. */
  async start(): Promise<void> {
    await this.connect();
    if (this.fake && this.opts.fakePlay) this.fake.startPlayer();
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

  private async refreshProject(project1: number) {
    if (!this.client) return;
    try {
      this.project = await loadProject(this.client, project1, 0);
    } catch (e) {
      this.opts.log?.(`(could not read project ${project1}: ${(e as Error).message})`);
    }
  }

  /** Reconnect if something is missing (unit plugged in later), at most every 2 s. */
  async ensure(): Promise<void> {
    if (this.client && this.midi) return;
    if (Date.now() - this.lastAttempt < 2000) return this.connecting ?? undefined;
    await this.connect();
  }

  requireClient(): Sp404Client {
    if (this.client) return this.client;
    throw new DeviceUnavailable(
      this.opts.fake ? "simulated unit not connected" : "the unit's USB serial link isn't connected. Plug the SP-404MKII in over USB-C (no hub), power it on; `404-agent doctor` shows what's missing.",
    );
  }

  requireMidi(): MidiPort {
    if (this.midi) return this.midi;
    throw new DeviceUnavailable("the unit's USB MIDI port isn't open. Check `amidi -l` lists the SP-404MKII and nothing else holds it (see README > MIDI access).");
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
      writes: {
        enabled: this.opts.allowWrites,
        doomosPatternWrites: this.opts.allowDoomosPatternWrites,
        note: this.opts.allowWrites
          ? "Pattern/chain files and SD:IMPORT audio may be written. Firmware is never written."
          : "Device writes are off (start the server with --allow-writes to enable pattern writes and audio import). Firmware is never written.",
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

  analyze(seconds = 16, bpm?: number): GrooveReport {
    return grooveReport(this.hits(seconds), { padNames: this.padNames, bpm, clockBpm: this.clockBpm(), clockStart: this.clockStart });
  }

  /** Quantise the last `seconds` of playing into a pattern and save it locally as .BIN + .mid. */
  capture(seconds = 16, bpm?: number, bars = 0, name?: string): { pattern: Pattern; bpm: number; files: { bin: string; mid: string } } {
    const hits = this.hits(seconds);
    const report = grooveReport(hits, { bpm, clockBpm: this.clockBpm() });
    if (!report.tempo || hits.length < 6) throw new Error(`not enough to capture: ${hits.length} hit(s) in the last ${seconds} s${report.tempo ? "" : ", tempo unknown (pass bpm)"}`);
    const t = timing(hits, report.tempo.bpm, report.tempo.source === "clock" ? this.clockStart : undefined)!;
    const pattern = transcribe(hits, report.tempo.bpm, t.phase, bars, this.clockStart ?? hits[0]!.t);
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
  async play(p: Pattern, bpm: number, loops: number, what: string): Promise<void> {
    await this.ensure();
    const port = this.requireMidi();
    await this.stop();
    const abort = new AbortController();
    const done = audition(port, p, bpm, loops, this.opts.midiMap, abort.signal)
      .catch((e) => this.opts.log?.(`(playback failed: ${(e as Error).message})`))
      .finally(() => {
        if (this.playback?.abort === abort) {
          this.playback = null;
          this.events.push({ type: "agent", action: "playback-ended", detail: what });
        }
      });
    this.playback = { abort, done, what };
    this.events.push({ type: "agent", action: "playback-started", detail: { what, bpm, loops } });
  }

  async stop(): Promise<boolean> {
    const pb = this.playback;
    if (!pb) return false;
    this.playback = null;
    pb.abort.abort();
    await pb.done;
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

  /** Guarded: refused unless the server was started with --allow-writes (and the firmware rules allow it). */
  async writePattern(project1: number, slot: number, p: Pattern): Promise<string> {
    await this.ensure();
    const client = this.requireClient();
    const path = `${projectDir(project1)}/PTN/${patternFileName(slot)}`;
    await client.writePatternLive(project1, path, serializePattern(p));
    this.events.push({ type: "agent", action: "write-pattern", detail: { project: project1, slot: padLabel(slot) } });
    return path;
  }

  /** Guarded: copy a local audio file into SD:IMPORT, where the unit's own IMPORT browser finds it. */
  async importAudio(localPath: string, name?: string): Promise<string> {
    await this.ensure();
    const client = this.requireClient();
    const target = `SD:IMPORT/${basename(name ?? localPath)}`;
    await client.writeFile(target, readFileSync(localPath));
    this.events.push({ type: "agent", action: "import-audio", detail: target });
    return target;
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
