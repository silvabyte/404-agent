/**
 * A live connection to one SP-404MKII: it owns the serial link and the USB MIDI port, turns
 * what the unit does into a sequenced event timeline, and offers the actions a connected
 * agent can take (play pads, play patterns, send MIDI, read and write project files).
 *
 * It has no opinions about what the agent should do with any of this. Coaching, jamming,
 * teaching and automation are all things a connected agent does with the same primitives.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Semaphore } from "effect";
import { attempt, DeviceError, DeviceUnavailable, messageOf, problem, Problem, type UnitError } from "../errors";
import type { PadHit, Sp404Client } from "../device/client";
import type { FakeSp404 } from "../device/fake";
import { grooveReport, timing, transcribe, type GrooveReport, type Reference } from "../analysis/groove";
import { compareToTarget, type DrillReport } from "../analysis/drill";
import { patternToSteps } from "../formats/steps";
import { patternToSmf } from "../formats/smf";
import { BANKS, padLabel, parsePadLabel, patternFileName, projectDir } from "../formats/pads";
import { info, serializePattern, type Pattern } from "../formats/pattern";
import { audition, auditionLength, type ClickOptions } from "../midi/audition";
import type { MidiPort } from "../midi/io";
import { extSourceNote, noteToPad, padToNote } from "../midi/map";
import { MidiParser, noteOff, noteOn } from "../midi/parse";
import { EventLog, type LiveEvent, type LiveEventBody } from "./events";
import { History, type ChangeInfo } from "../history/history";
import { fileKey, fxKey, instrumentKey, padKey, projectKey, smpPath } from "../history/keys";
import { FX_CC, FX_TARGETS, UnitStore, smpChannels, type FxState, type FxTarget } from "../history/unit";
import { buildChain, type Chain } from "../formats/chain";
import { describeBlock, diffBlocks, isEmpty, newSampleBlock, planEdit, type PadBlock, type PadEdit } from "../formats/padblock";
import { planSettings, setTempoHeard, tempoHeard, type SettingsEdit } from "../formats/project";
import { GLOBAL_TARGET } from "../protocol/control";
import { assertWritable, normalizeToolPath } from "../device/safety";
import { PLAY_LEAD_MS, unitPlayer } from "../audio/play";
import { recordUnit } from "../audio/record";
import { frames as pcmFrames, parseWav, pcmToSmp, type Pcm } from "../audio/pcm";
import { changeInstruments, linkedPads, readInstruments, type InstrumentSettings } from "../doomos/unit";
import type { Binding } from "../formats/bindings";
import { describeInstrumentOn } from "../doomos/instruments";
import { nonStockData, openDevice, openMidiPort, pluggedIn, type Device, type DeviceOptions } from "./device";
import { UnitView } from "./view";
import { currentCall, forNobody } from "../sessions/recorder";
import { recordMidi } from "../sessions/wire";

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

interface Playback { fiber: Fiber.Fiber<void>; what: string; grid: PlayedGrid }

/** The open unit and everything running on it. Closing `scope` closes both ports. */
interface Open<T> { value: T; scope: Scope.Closeable }

/** A pattern is played only once the unit has rendered it, and nobody waits for longer than this. */
const LONGEST_RENDER_MS = 45_000;

/** A pattern in a slot, and how to play it. `bpm`: without one, what's set for it. */
interface PlaySlot {
  project1: number; slot: number; bpm?: number; loops: number; what: string; click?: Omit<ClickOptions, "onStart">;
  /** Something to do while the unit renders it, which takes about `ms`. */
  meanwhile?: (ms: number) => Effect.Effect<void>;
}

/** Recording takes a moment to start, so what's played for it waits this long. */
const HEAR_LEAD_MS = 500;
/** How often to look for a unit that isn't there, and the least time between two tries at opening it. */
const RETRY_MS = 2000;
/** The status poll finds pad hits when there's no MIDI to do it, so then it's faster. */
const POLL_MS = { midi: 500, noMidi: 100 };

/** The session the tools work on. */
export class Session extends Context.Service<Session, LiveSession>()("404-agent/live/Session") {
  /** A session that closes with its layer. It connects when someone calls start(). */
  static readonly layer = (opts: SessionOptions) => Layer.effect(Session, LiveSession.make(opts));
}

export class LiveSession {
  readonly events = new EventLog();
  private serial: Open<Device> | null = null;
  private midiPort: Open<MidiPort> | null = null;
  private fakeUnit: FakeSp404 | null = null;
  private lastAttempt = 0;
  private connecting: Deferred.Deferred<void> | null = null;
  /** Reconnects between start() and close(). */
  private keeper: Fiber.Fiber<void> | null = null;
  /** What's been logged since the last connection opened or broke, so that trying again and again doesn't repeat it. */
  private said = new Set<string>();
  /** Opening waits until closing is done (it takes seconds on a real unit): two links on one port steal each other's replies. */
  private ports = Semaphore.makeUnsafe(1);
  private clockTicks: number[] = [];
  private clockStart: number | undefined;
  private lastSel: { project: number; bank: number } | null = null;
  private playback: Playback | null = null;
  /** The pattern being rendered to play it, if there is one. */
  private rendering: { stopped: boolean; fiber?: Fiber.Fiber<unknown, unknown> } | null = null;
  /** Starting one playback at a time: two at once could both stop the old one and leave one unstoppable. */
  private starting = Semaphore.makeUnsafe(1);
  /** Notes still to be let go of, a moment after trigger. */
  private releasing = new Set<Fiber.Fiber<void>>();
  /** The beat grid of the last thing this server played (a demo or a click), for timing takes against it. */
  private played: PlayedGrid | null = null;
  /** Changes (or undo/redo) under way. */
  private changing = 0;
  /** What's on the unit. Nothing else here remembers any of it (view.ts). */
  readonly view = new UnitView({
    client: () => this.client,
    changing: () => this.changing > 0,
    onChange: (c) => { this.events.push({ type: "changed", ...c }); },
  });
  /** DOOM OS data was found on the unit since it was connected. */
  private sawDoomos = false;
  /** Effect values set through this server (the unit can't be asked for them). */
  fx: Record<string, FxState> = {};
  readonly history: History;
  private store: UnitStore;

  /** A session that closes with its scope. */
  static make(opts: SessionOptions): Effect.Effect<LiveSession, never, Scope.Scope> {
    return Effect.acquireRelease(Effect.sync(() => new LiveSession(opts)), (s) => s.close());
  }

  /** Opens nothing: reading the change history needs no unit. */
  constructor(readonly opts: SessionOptions) {
    this.events.onEvent = (e) => opts.recorder?.event(e);
    this.store = new UnitStore({ client: this.requireClient(), fx: this.fx, sendCc: (ch, cc, v) => this.sendCc(ch, cc, v) });
    this.history = new History(opts.historyDir(), this.store);
    // Remember effect values from earlier sessions, so undo can still put them back.
    const fxDir = join(this.history.dir, "fx");
    if (existsSync(fxDir)) for (const f of readdirSync(fxDir)) if (f.endsWith(".json")) try { this.fx[f.slice(0, -5)] = JSON.parse(readFileSync(join(fxDir, f), "utf8")); } catch {}
  }

  private get device(): Device | null { return this.serial?.value ?? null; }
  private get midi(): MidiPort | null { return this.midiPort?.value ?? null; }
  get client(): Sp404Client | null { return this.device?.client ?? null; }
  get fake(): FakeSp404 | null { return this.device?.fake ?? null; }
  get firmware() {
    if (this.opts.firmware !== "auto") return this.opts.firmware;
    const found = this.device?.firmware ?? "unknown";
    // A unit that's still starting up may not answer the check made on connecting, and DOOM OS only leaves data in projects it was used in.
    return found === "unknown" && this.sawDoomos ? "doomos" : found;
  }

  /** Entries in a project's folder that stock firmware doesn't write. They show it's DOOM OS. */
  nonStock(project1: number): Effect.Effect<string[], UnitError> {
    return Effect.flatMap(this.requireClient(), (c) => nonStockData(c, project1)).pipe(Effect.tap((found) => Effect.sync(() => { if (found.length) this.sawDoomos = true; })));
  }

  private started = Deferred.makeUnsafe<void>();

  /** Done once the first connection attempt (from start) is over. Tools wait for it. */
  ready: Effect.Effect<void> = Effect.void;

  /**
   * Connect to whatever is there, and reconnect until close(). A missing unit is fine: it can be plugged in or turned
   * on later, and unplugged or turned off at any point.
   */
  start(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const started = (this.started = Deferred.makeUnsafe<void>());
      this.ready = Deferred.await(started);
      this.keeper ??= Effect.runFork(this.keepConnected());
      return this.connect().pipe(
        Effect.andThen(Effect.sync(() => { if (this.fake && this.opts.fakePlay) this.fake.startPlayer(); })),
        Effect.ensuring(Deferred.succeed(started, undefined)),
      );
    });
  }

  /** Open what's missing once it's there again. */
  private keepConnected(): Effect.Effect<void> {
    const look = Effect.suspend(() => {
      if (this.client && this.midi) return Effect.void;
      const there = pluggedIn(this.opts, this.fakeUnit);
      return (!this.client && there.serial) || (!this.midi && there.midi) ? this.connect() : Effect.void;
    });
    return Effect.forever(Effect.andThen(Effect.sleep(RETRY_MS), look));
  }

  /** Callers that come while it's connecting share the attempt, so one of them going away doesn't stop it. */
  private connect(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.connecting) return Deferred.await(this.connecting);
      const done = (this.connecting = Deferred.makeUnsafe<void>());
      return Effect.uninterruptible(this.doConnect().pipe(
        Effect.ensuring(Effect.suspend(() => { this.connecting = null; return Deferred.succeed(done, undefined); })),
      ));
    });
  }

  private readonly log = (m: string) => this.opts.log?.(m);
  /** Log why something didn't open, once. */
  private readonly logOnce = (m: string) => {
    if (this.said.has(m)) return;
    this.said.add(m);
    this.log(m);
  };

  /** Whichever call notices that the unit isn't open, opening it is for all that follow. */
  private doConnect(): Effect.Effect<void> {
    return forNobody(this.ports.withPermit(Effect.gen({ self: this }, function* () {
      this.lastAttempt = Date.now();
      if (!this.client) yield* this.connectSerial();
      if (!this.midi) yield* this.connectMidi();
    })));
  }

  /** Open something in a scope of its own, which is closed again if that fails. */
  private open<T, E>(open: Effect.Effect<T, E, Scope.Scope>): Effect.Effect<Open<T>, E> {
    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const value = yield* open.pipe(Scope.provide(scope), Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))));
      return { value, scope };
    });
  }

  private connectSerial(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const old = this.serial;
      const opened = yield* this.open(openDevice({ ...this.opts, serial: "optional", log: this.logOnce }, this.fakeUnit ?? undefined)).pipe(
        Effect.catch((e) => Effect.sync(() => { this.logOnce(`(${e.message})`); return null; })),
      );
      if (!opened) return;
      this.serial = opened;
      this.fakeUnit = opened.value.fake;
      if (old) yield* Scope.close(old.scope, Exit.void);
      const c = opened.value.client;
      if (!c) return;
      c.onSettings((s) => this.view.sawSettings(s));
      c.onReload(() => this.view.lookAgain());
      c.onStatus((s) => {
        // A look or a change of ours in another project, not the person going there.
        if (c.away) return;
        this.view.at(s.project + 1, s.bank);
        if (this.lastSel && s.project === this.lastSel.project && s.bank === this.lastSel.bank) return;
        const projectChanged = this.lastSel?.project !== s.project;
        this.lastSel = { project: s.project, bank: s.bank };
        const pad = s.bank * 16 + s.pad;
        this.pushNamed({ type: "selection", project: s.project + 1, bank: BANKS[s.bank] ?? "?", pad: padLabel(pad), name: "" }, pad);
        if (projectChanged) Effect.runFork(Effect.forkIn(Effect.ignore(this.nonStock(s.project + 1)), opened.scope, { startImmediately: true }));
      });
      c.onHit((h) => { if (!this.midi) this.pushHit(h); });
      c.onDeviceError((code) => this.events.push({ type: "device-error", code }));
      this.said.clear();
      this.events.push({ type: "connection", state: "serial-connected", detail: opened.value.serialPath ?? undefined });
      // It may be gone already.
      c.onLost((why) => this.lose("serial", opened, why));
      if (c.lost !== undefined) return;
      yield* c.setPollInterval(this.midi ? POLL_MS.midi : POLL_MS.noMidi);
      yield* c.start();
      yield* Effect.forkIn(this.view.watch(c), opened.scope);
    });
  }

  private connectMidi(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // Never a real unit's port for a simulated one.
      if (this.opts.fake && !this.fakeUnit) return;
      const opened = yield* this.open(openMidiPort({ midi: this.opts.midi, log: this.logOnce }, this.fakeUnit));
      if (!opened.value) return;
      const { recorder, midiMap } = this.opts, port = recorder ? recordMidi(opened.value, recorder, midiMap) : opened.value;
      const mine = (this.midiPort = { value: port, scope: opened.scope });
      this.said.clear();
      this.events.push({ type: "connection", state: "midi-connected", detail: port.name });
      const parser = new MidiParser();
      port.onMessage((b) => {
        const now = Date.now();
        for (const ev of parser.push(b)) this.onMidi(ev, now);
      });
      port.onLost?.((why) => this.lose("midi", mine, why));
      if (this.midi && this.client) yield* this.client.setPollInterval(POLL_MS.midi);
    });
  }

  /** The cable came out or the unit went off. Let go of the dead port, so that a new one can be opened. */
  private lose(which: "serial" | "midi", was: Open<unknown>, why: string) {
    // An old port can't take the one opened since down with it.
    if (was !== (which === "serial" ? this.serial : this.midiPort)) return;
    this.said.clear();
    if (which === "serial") {
      this.serial = null;
      this.lastSel = null;
      // Anything may be on it when it's back, or it may be another one.
      this.view.forgetAll();
      this.sawDoomos = false;
    } else {
      this.midiPort = null;
      Effect.runFork(this.stop());
      if (this.client) Effect.runFork(this.client.setPollInterval(POLL_MS.noMidi));
    }
    this.log(`(lost the ${which === "serial" ? "serial" : "MIDI"} connection: ${why})`);
    this.events.push({ type: "connection", state: `${which}-lost`, detail: why });
    Effect.runFork(this.ports.withPermit(Scope.close(was.scope, Exit.void)));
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
    this.pushNamed({ type: "pad", pad: padLabel(h.pad), name: "", velocity: h.velocity, source: h.source === "replay" ? "midi" : h.source }, h.pad, h.t);
  }

  /** An event about a pad, with its name. An old name is put right a moment later: read events with recent(). */
  private pushNamed(e: Extract<LiveEventBody, { name: string }>, pad: number, t?: number) {
    const ev = this.events.push({ ...e, name: this.view.lastName(pad) }, t) as LiveEvent & { name: string };
    this.view.checkName(pad, (name) => { ev.name = name; });
  }

  /** The project the unit is in. */
  currentProject(): Effect.Effect<number, UnitError> {
    return Effect.andThen(this.ensure(), Effect.flatMap(this.requireClient(), (c) => c.whereItIs(Effect.succeed)));
  }

  /** Reconnect now if something is missing, rather than when keepConnected next looks. At most every 2 s. */
  ensure(): Effect.Effect<void> {
    return Effect.andThen(this.refreshSimulated(), Effect.suspend(() => {
      if (this.client && this.midi) return Effect.void;
      if (Date.now() - this.lastAttempt < RETRY_MS) return this.connecting ? Deferred.await(this.connecting) : Effect.void;
      return this.connect();
    }));
  }

  requireClient(): Effect.Effect<Sp404Client, DeviceUnavailable> {
    return Effect.suspend(() => this.client ? Effect.succeed(this.client) : Effect.fail(new DeviceUnavailable({
      message: this.opts.fake ? "simulated unit not connected" : "the SP-404MKII isn't connected. Ask the person to plug it in with USB-C (no hub) and power it on. It connects on its own within a few seconds. If it doesn't, run `404-agent doctor`.",
    })));
  }

  requireMidi(): Effect.Effect<MidiPort, DeviceUnavailable> {
    return Effect.suspend(() => this.midi ? Effect.succeed(this.midi) : Effect.fail(new DeviceUnavailable({
      message: "the unit's USB MIDI port isn't open. Check that `amidi -l` lists the SP-404MKII and no other program is using it.",
    })));
  }

  /** Send MIDI. It only fails if the port is gone. */
  private send(port: MidiPort, bytes: Uint8Array): Effect.Effect<void, DeviceError> {
    return Effect.try({ try: () => port.send(bytes), catch: (e) => new DeviceError({ message: `lost the 404's MIDI port (${messageOf(e)}). It was unplugged or turned off` }) });
  }

  /** Tempo from MIDI clock, if the unit has sent clock in the last second. */
  clockBpm(): number | undefined {
    const ticks = this.clockTicks;
    if (ticks.length < 25 || Date.now() - ticks.at(-1)! > 1000) return undefined;
    const bpm = 60000 / (((ticks.at(-1)! - ticks[0]!) / (ticks.length - 1)) * 24);
    return bpm > 30 && bpm < 300 ? bpm : undefined;
  }

  status() {
    return Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const { unit, project } = this.client ? yield* this.selection(this.client).pipe(Effect.catch((e) => Effect.succeed({ unit: { error: e.message }, project: null }))) : { unit: null, project: null };
      return {
        connection: {
          serial: this.device?.serialPath ?? null,
          midi: this.midi?.name ?? null,
          simulated: !!this.opts.fake,
        },
        firmware: this.firmware,
        unit,
        project,
        tempoFromClock: this.clockBpm() ?? null,
        // The latest few, so an agent that hasn't been following events still sees that something changed.
        changedByHand: this.events.latest("changed", 5),
        history: {
          ...(({ undoDepth, redoDepth }) => ({ undoDepth, redoDepth }))(this.history.stacks(0)),
          lastChange: this.history.stacks(1).undo[0]?.label ?? null,
          dir: this.history.dir,
          note: "Every change to the unit is committed to this git history; undo/redo put it back. Firmware and bootloader files are never written.",
        },
        playback: this.playback?.what ?? null,
        eventCursor: this.events.cursor,
      };
    });
  }

  private selection(client: Sp404Client) {
    return Effect.gen({ self: this }, function* () {
      // Not halfway a change of ours, when the unit may be in another project.
      const s = yield* client.whereItIs(() => client.status());
      const pad = s.bank * 16 + s.pad, number = s.project + 1;
      const [name] = (yield* this.view.padNames([pad], number)).slice(pad);
      const settings = yield* client.projectSettings(number);
      return {
        unit: { project: number, bank: BANKS[s.bank], selectedPad: padLabel(pad), selectedPadName: name ?? "", sounding: s.position !== null, onMenuScreen: s.workingMode !== 0 },
        project: { number, name: settings.name, tempo: settings.tempo, tempoNow: tempoHeard(settings, s.bank), nonStockData: yield* this.nonStock(number) },
      };
    });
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

  /** Names of the pads hit in the last `seconds`. */
  hitNames(seconds: number): Effect.Effect<string[]> {
    return Effect.suspend(() => this.view.padNames(new Set(this.hits(seconds).map((h) => h.pad))));
  }

  analyze(seconds = 16, bpm?: number, padNames: string[] = []): GrooveReport & { hitsOutsideTheClick?: number } {
    const { hits, ref, outside } = this.take(seconds, bpm);
    const r = grooveReport(hits, { padNames, bpm, ...(ref ? { reference: ref } : { clockBpm: this.clockBpm() }) });
    return outside ? { ...r, hitsOutsideTheClick: outside } : r;
  }

  /**
   * Compare the last `seconds` of playing with a target pattern (a practice drill). Tempo: what
   * this server played along with it, else the one given, else MIDI clock, else the one set on the unit.
   */
  compare(seconds: number, target: Pattern, bpm?: number): Effect.Effect<DrillReport & { tempoSource: string; hitsOutsideTheClick?: number }, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const { hits, ref, outside } = yield* attempt(() => this.take(seconds, bpm));
      const clock = bpm || ref ? undefined : this.clockBpm();
      const tempo = ref?.bpm ?? bpm ?? clock ?? (yield* this.view.tempoNow())?.bpm;
      const { notes, bars, beatsPerBar } = patternToSteps(target);
      const padNames = yield* this.view.padNames(new Set([...hits.map((h) => h.pad), ...notes.map((n) => parsePadLabel(n.pad))]));
      return yield* attempt(() => {
      if (!tempo) throw new Problem({ message: "tempo unknown: pass bpm" });
      const report = compareToTarget(hits, { notes: notes.map((n) => ({ step: n.step, pad: parsePadLabel(n.pad), velocity: n.velocity })), steps: bars * beatsPerBar * 4, stepsPerBar: beatsPerBar * 4 }, tempo, {
        reference: ref ?? undefined,
        padNames,
      });
      const source = ref ? (ref.against === "MIDI clock" ? "clock" : "playback") : bpm ? "given" : clock ? "clock" : "project";
      return { tempoSource: source, ...(outside ? { hitsOutsideTheClick: outside } : {}), ...report };
      });
    });
  }

  /** Quantise the last `seconds` of playing into a pattern and save it locally as .BIN + .mid. */
  capture(seconds = 16, bpm?: number, bars = 0, name?: string): Effect.Effect<{ pattern: Pattern; bpm: number; files: { bin: string; mid: string } }, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const { pattern, bpm: played } = yield* attempt(() => {
        const { hits, ref } = this.take(seconds, bpm);
        const report = grooveReport(hits, { bpm, ...(ref ? { reference: ref } : { clockBpm: this.clockBpm() }) });
        if (!report.tempo || hits.length < 6) throw new Problem({ message: `not enough to capture: ${hits.length} hit(s) in the last ${seconds} s${report.tempo ? "" : ". Pass bpm"}` });
        // A reference's exact tempo, so its grid doesn't drift over a long take.
        const bpmUsed = ref?.bpm ?? report.tempo.bpm;
        const t = timing(hits, bpmUsed, ref?.startMs)!;
        return { pattern: transcribe(hits, bpmUsed, t.phase, bars, ref?.startMs ?? this.clockStart ?? hits[0]!.t), bpm: report.tempo.bpm };
      });
      return { pattern, bpm: played, files: yield* this.savePattern(pattern, played, name ?? `capture-${stamp()}`) };
    });
  }

  savePattern(p: Pattern, bpm: number, name: string): Effect.Effect<{ bin: string; mid: string }, UnitError> {
    return attempt(() => {
      const safe = basename(name).replace(/[^\w.-]+/g, "_").replace(/\.(BIN|mid)$/i, "") || `pattern-${stamp()}`;
      const dir = this.opts.patternsDir();
      const bin = join(dir, `${safe}.BIN`), mid = join(dir, `${safe}.mid`);
      writeFileSync(bin, serializePattern(p));
      writeFileSync(mid, patternToSmf(p, bpm));
      return { bin, mid };
    });
  }

  /** Play pads on the unit now (or `atMs` from now), over USB MIDI. Once started it plays all of them, even if the call is cancelled. */
  trigger(hits: Array<{ pad: string; velocity?: number; atMs?: number }>): Effect.Effect<number, UnitError> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const port = yield* this.requireMidi();
      const parsed = yield* attempt(() => hits.map((h) => ({ note: padToNote(parsePadLabel(h.pad), this.opts.midiMap), velocity: Math.max(1, Math.min(127, Math.round(h.velocity ?? 100))), atMs: Math.max(0, h.atMs ?? 0) })));
      this.events.push({ type: "agent", action: "trigger", detail: hits.map((h) => h.pad) });
      const t0 = Date.now();
      for (const h of parsed.sort((a, b) => a.atMs - b.atMs)) {
        const wait = t0 + h.atMs - Date.now();
        if (wait > 1) yield* Effect.sleep(wait);
        yield* this.send(port, noteOn(...h.note, h.velocity));
        const release = yield* Effect.forkDetach(Effect.andThen(Effect.sleep(80), Effect.ignore(this.send(port, noteOff(...h.note)))));
        this.releasing.add(release);
        release.addObserver(() => this.releasing.delete(release));
      }
      return parsed.length;
    }));
  }

  /**
   * Start playing a pattern on the unit in the background, a note at a time over MIDI. Replaces whatever is playing. The unit
   * takes no pitch with a pad's note, so this is for patterns without pitches: playSlot plays the others.
   */
  play(p: Pattern, bpm: number, loops: number, what: string, click: Omit<ClickOptions, "onStart"> = {}): Effect.Effect<{ countInMs: number; totalMs: number }, UnitError> {
    return this.starting.withPermit(Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const port = yield* this.requireMidi();
      yield* this.stop();
      return yield* this.startPlaying(p, bpm, loops, what, click, (clicks) => audition(port, p, bpm, loops, this.opts.midiMap, clicks));
    }));
  }

  /**
   * Play a pattern from a slot with its pitches. Nothing starts the unit's sequencer from outside, and pads take no pitch
   * over MIDI, but the unit renders a pattern on request. So have it do that, then play the sound through the unit's USB
   * input. That takes as long as the pattern first. Returns the tempo it really rendered it at.
   */
  playSlot(p: Pattern, o: PlaySlot): Effect.Effect<{ countInMs: number; totalMs: number; bpm: number }, UnitError> {
    return this.starting.withPermit(Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const port = yield* this.requireMidi(), { loops, what, click = {} } = o;
      const player = yield* this.fake ? Effect.succeed(this.fake.play) : unitPlayer;
      yield* this.stop();
      const sound = yield* this.renderSlot(p, o);
      const { bars, beatsPerBar } = info(p);
      const bpm = Math.round((bars * beatsPerBar * 60 * sound.rate * 100) / pcmFrames(sound)) / 100;
      const [ch, note] = extSourceNote(this.opts.midiMap), open = this.send(port, noteOn(ch, note, 127)), shut = this.send(port, noteOff(ch, note));
      const silenceMs = click.clickPad === undefined ? 0 : auditionLength(p, bpm, loops, click.countIn).countInMs;
      const len = yield* this.startPlaying(p, bpm, loops, what, click, (clicks) => Effect.acquireUseRelease(
        open,
        () => Effect.all([player({ sound, times: loops, silenceMs }), Effect.andThen(Effect.sleep(PLAY_LEAD_MS), audition(port, p, bpm, loops, this.opts.midiMap, { ...clicks, muted: true }))], { concurrency: "unbounded", discard: true }),
        // The unit can be set to switch with each note, not to follow it. A note on and off ends with it off either way.
        () => Effect.ignore(Effect.andThen(open, shut)),
      ));
      return { ...len, bpm };
    }));
  }

  /** The sound of a pattern played once by the unit. */
  private renderSlot(p: Pattern, { project1, slot, bpm, meanwhile }: PlaySlot): Effect.Effect<Pcm, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const { bars, beatsPerBar } = info(p), bank = slot >> 4;
      const set = tempoHeard(yield* (yield* this.requireClient()).projectSettings(project1), bank).bpm;
      const ms = (bars * beatsPerBar * 60000) / (bpm ?? set);
      if (ms > LONGEST_RENDER_MS) return yield* new Problem({ message: `this pattern has pitches and is ${Math.round(ms / 1000)} s long. The unit has to play it to itself first, which works up to ${LONGEST_RENDER_MS / 1000} s. The person can play it on the unit` });
      const now: NonNullable<LiveSession["rendering"]> = (this.rendering = { stopped: false });
      const wav = (c: Sp404Client) => Effect.suspend((): Effect.Effect<Uint8Array, UnitError> => (now.stopped ? problem("stopped before it played") : c.renderPattern(slot, ms)));
      const atTempo = (to: number) => Effect.map(
        // It ends with the tempo put back, so there's nothing to undo. Unless that fails: then this is a change like any other.
        this.change(`play a pattern at ${to} BPM`, [projectKey(project1)], this.inProject(project1, (c) => Effect.gen(function* () {
          const cur = yield* c.projectSettings(project1);
          const tempo = (t: number) => Effect.flatMap(attempt(() => planSettings(cur, setTempoHeard(cur, bank, t, {}))), (plan) => c.setParams(GLOBAL_TARGET, plan.params));
          return yield* Effect.acquireUseRelease(tempo(to), () => wav(c), () => tempo(tempoHeard(cur, bank).bpm));
        }))),
        (r) => r.result,
      );
      // On its own, because it runs to its end: whoever gives up on it stops it first.
      const render = yield* Effect.forkDetach(bpm === undefined || bpm === set ? this.changingUnit([], this.inProject(project1, wav)) : atTempo(bpm));
      now.fiber = render;
      const done = Fiber.join(render).pipe(
        Effect.onInterrupt(() => this.stopRendering()),
        Effect.ensuring(Effect.sync(() => { this.rendering = null; })),
      );
      const file = yield* meanwhile ? Effect.raceFirst(done, Effect.andThen(meanwhile(ms), Effect.never)) : done;
      if (now.stopped) return yield* problem("stopped before it played");
      return yield* attempt(() => parseWav(file)).pipe(Effect.mapError((e) => new Problem({ message: `can't read what the unit rendered: ${e.message}` })));
    });
  }

  /** Run a playback in the background, and keep track of it. */
  private startPlaying(p: Pattern, bpm: number, loops: number, what: string, click: Omit<ClickOptions, "onStart">, sounding: (click: ClickOptions) => Effect.Effect<void, UnitError>): Effect.Effect<{ countInMs: number; totalMs: number }> {
    return Effect.gen({ self: this }, function* () {
      const len = auditionLength(p, bpm, loops, click.clickPad === undefined ? 0 : click.countIn);
      const grid: PlayedGrid = { bpm, fromMs: Date.now(), stepZeroMs: Date.now() + len.countInMs, toMs: Date.now() + len.totalMs, click: click.clickPad !== undefined,
        // What the person hears through the take: the click, or the pattern itself after a count-in.
        against: click.clickPad !== undefined && (click.muted || click.click) ? "the click" : "the demo" };
      this.played = grid;
      const run = sounding({
        ...click,
        onStart: (stepZeroMs) => { grid.stepZeroMs = stepZeroMs; grid.fromMs = stepZeroMs - len.countInMs; grid.toMs = grid.fromMs + len.totalMs; },
      }).pipe(
        Effect.catch((e) => Effect.sync(() => this.log(`(playback failed: ${e.message})`))),
        // Unless stop() already took it down.
        Effect.ensuring(Effect.sync(() => {
          if (this.playback?.grid !== grid) return;
          this.playback = null;
          this.events.push({ type: "agent", action: "playback-ended", detail: what });
        })),
      );
      this.playback = { fiber: yield* Effect.forkDetach(run), what, grid };
      this.events.push({ type: "agent", action: "playback-started", detail: { what, bpm, loops, ...click } });
      return len;
    });
  }

  /** A click take from play_pattern that is still going, if there is one. */
  clickUnderWay(): { fromMs: number; toMs: number; bpm: number } | null {
    const g = this.playback?.grid;
    return g && g.click && Date.now() < g.toMs ? { fromMs: g.fromMs, toMs: g.toMs, bpm: g.bpm } : null;
  }

  /** Whether play_pattern is still playing. */
  get playing(): boolean { return this.playback !== null; }

  /** Done when the current playback ends (or at once if nothing plays). */
  finished(): Effect.Effect<void> {
    return Effect.suspend(() => (this.playback ? Effect.asVoid(Fiber.await(this.playback.fiber)) : Effect.void));
  }

  /** Done once the unit has stopped, and is back as it was. */
  private stopRendering(): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      const now = this.rendering;
      if (!now) return Effect.succeed(false);
      now.stopped = true;
      this.client?.stopRender();
      return Effect.as(now.fiber ? Fiber.await(now.fiber) : Effect.void, true);
    });
  }

  stop(): Effect.Effect<boolean> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      const rendering = yield* this.stopRendering(), pb = this.playback;
      if (!pb) return rendering;
      this.playback = null;
      yield* Fiber.interrupt(pb.fiber);
      // Stopped early: the grid only holds up to here.
      pb.grid.toMs = Math.min(pb.grid.toMs, Date.now());
      this.events.push({ type: "agent", action: "playback-stopped", detail: pb.what });
      return true;
    }));
  }

  sendMidi(msgs: MidiOut[]): Effect.Effect<number, UnitError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const port = yield* this.requireMidi();
      yield* Effect.forEach(yield* attempt(() => msgs.map(encodeMidi)), (b) => this.send(port, b), { discard: true });
      this.events.push({ type: "agent", action: "midi", detail: msgs });
      return msgs.length;
    });
  }

  selectProject(project1: number): Effect.Effect<void, UnitError> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      yield* attempt(() => projectDir(project1));
      yield* (yield* this.requireClient()).selectProject(project1);
      this.events.push({ type: "agent", action: "select-project", detail: project1 });
    }));
  }

  // ---------------------------------------------------------------- changes (all versioned)

  private sendCc(channel: number, controller: number, value: number): Effect.Effect<void, UnitError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      const port = yield* this.requireMidi();
      yield* this.send(port, yield* attempt(() => encodeMidi({ type: "cc", channel, controller, value })));
    });
  }

  /** Pick up what another --fake process saved. Never fails a call. */
  private refreshSimulated(): Effect.Effect<void> {
    return Effect.suspend(() => {
      // Not in the middle of a change: it would apply to a unit it didn't read.
      if (this.changing || !this.device) return Effect.void;
      return this.device.refresh.pipe(Effect.catch((e) => Effect.sync(() => this.log(`(could not reload the simulated unit: ${e.message})`))));
    });
  }

  /** Save the simulated unit if it's kept between runs. Never fails a change. */
  private persist(): Effect.Effect<void> {
    return Effect.suspend(() => this.device?.persist ?? Effect.void).pipe(Effect.catch((e) => Effect.sync(() => this.log(`(could not save the simulated unit: ${e.message})`))));
  }

  /** Everything that changes the unit goes through here: it runs to its end, what was seen of `keys` is dropped, and the simulated unit is saved. */
  private changingUnit<A, E>(keys: string[], run: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      this.changing++;
      return yield* run.pipe(Effect.ensuring(Effect.suspend(() => { this.view.forget(keys); this.changing--; return this.persist(); })));
    }));
  }

  /** Run a change under version control and log it on the timeline. */
  private change<R, E>(label: string, keys: string[], apply: Effect.Effect<R, E>): Effect.Effect<{ result: R; change: ChangeInfo }, E | UnitError> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      this.opts.recorder?.add({ type: "change", call: currentCall(), label, keys });
      const r = yield* this.changingUnit(keys, this.history.change(label, keys, apply));
      if (r.change.id !== null) this.events.push({ type: "agent", action: "change", detail: { id: r.change.id, label, commit: r.change.commit } });
      return r;
    }));
  }

  /** Do something with the unit in a project, then put the unit back in the one it was in. */
  private inProject<A, E>(project1: number, use: (c: Sp404Client) => Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError | DeviceUnavailable> {
    return Effect.flatMap(this.requireClient(), (c) => c.inProject(project1, use(c)));
  }

  /** What the person said about patterns written from here into DOOM OS. Kept next to the change history, so it's asked once. */
  private get doomAnswerFile() { return join(dirname(this.history.dir), "doom-os.json"); }
  private askedDoom = false;

  private doomAnswer(): { patternsWork: boolean; at: string } | null {
    try { return JSON.parse(readFileSync(this.doomAnswerFile, "utf8")); } catch { return null; }
  }

  confirmDoomOs(patternsWork: boolean): Effect.Effect<void, UnitError> {
    return attempt(() => {
      mkdirSync(dirname(this.doomAnswerFile), { recursive: true });
      writeFileSync(this.doomAnswerFile, JSON.stringify({ patternsWork, at: new Date().toISOString() }) + "\n");
    });
  }

  /** What the agent should know about the pattern it just wrote, if DOOM OS is on the unit. */
  private doomNote(): string[] {
    if (this.firmware !== "doomos") return [];
    const said = this.doomAnswer();
    if (said) return said.patternsWork ? [] : [`On ${said.at.slice(0, 10)} the person said that patterns written from here don't come out right in DOOM OS. Check with them, and undo if it's wrong. If it works now, record that with confirm_doom_os.`];
    if (this.askedDoom) return [];
    this.askedDoom = true;
    return ["DOOM OS keeps its own data for each project, and nobody has confirmed yet that it takes patterns written from outside. Ask the person, once, if this one plays right in DOOM OS, and record what they say with confirm_doom_os. If it's wrong, undo."];
  }

  writePattern = Effect.fnUntraced(function* (this: LiveSession, project1: number, slot: number, p: Pattern) {
    const { path, data } = yield* attempt(() => ({ path: patternPath(project1, slot), data: serializePattern(p) }));
    const r = yield* this.change(`write pattern ${padLabel(slot)} in project ${project1}`, [fileKey(path)], Effect.flatMap(this.requireClient(), (c) => c.writePatternLive(project1, path, data)));
    return { path, change: r.change, notes: this.doomNote() };
  });

  deletePattern = Effect.fnUntraced(function* (this: LiveSession, project1: number, slot: number) {
    const path = yield* attempt(() => patternPath(project1, slot));
    const remove = Effect.flatMap(this.requireClient(), (c) => Effect.gen(function* () {
      if (!(yield* c.stat(path))) return yield* new Problem({ message: `project ${project1} has no pattern ${padLabel(slot)}` });
      yield* c.withReload(project1, c.deleteFile(path));
    }));
    const r = yield* this.change(`delete pattern ${padLabel(slot)} in project ${project1}`, [fileKey(path)], remove);
    return { path, change: r.change };
  });

  writeChain = Effect.fnUntraced(function* (this: LiveSession, project1: number, index: number, chain: Chain) {
    if (!(index >= 0 && index <= 15)) return yield* new Problem({ message: "chain must be 1-16" });
    const { path, data } = yield* attempt(() => ({ path: `${projectDir(project1)}/PTN/PATTERNCHAIN_${String(index).padStart(2, "0")}.CHN`, data: new TextEncoder().encode(buildChain(chain)) }));
    const r = yield* this.change(`write chain ${index + 1} in project ${project1}`, [fileKey(path)], Effect.flatMap(this.requireClient(), (c) => c.writePatternLive(project1, path, data)));
    return { path, change: r.change };
  });

  /** Write any file on the unit (firmware/bootloader files excepted). */
  writeFile = Effect.fnUntraced(function* (this: LiveSession, path: string, data: Uint8Array) {
    const p = yield* attempt(() => normalizeToolPath(path));
    yield* assertWritable(p);
    const r = yield* this.change(`write ${p}`, [fileKey(p)], this.store.write([{ key: fileKey(p), data }]));
    return { path: p, bytes: data.length, change: r.change, warnings: r.result };
  });

  deleteFile = Effect.fnUntraced(function* (this: LiveSession, path: string) {
    const p = yield* attempt(() => normalizeToolPath(path));
    yield* assertWritable(p);
    const remove = Effect.flatMap(this.requireClient(), (c) => Effect.gen({ self: this }, function* () {
      const st = yield* c.stat(p);
      if (!st) return yield* new Problem({ message: `no such file: ${p}` });
      if (st.isDir) return yield* new Problem({ message: `${p} is a directory` });
      yield* this.store.write([{ key: fileKey(p), data: null }]);
    }));
    const r = yield* this.change(`delete ${p}`, [fileKey(p)], remove);
    return { path: p, change: r.change };
  });

  /** Copy a local audio file into SD:IMPORT, where the unit's own IMPORT browser finds it. */
  importAudio = Effect.fnUntraced(function* (this: LiveSession, localPath: string, name?: string) {
    const target = `SD:IMPORT/${basename(name ?? localPath)}`;
    const r = yield* this.writeFile(target, yield* attempt(() => readFileSync(localPath)));
    return { wrote: target, change: r.change };
  });

  /** Put audio onto a pad (in the given or current project), replacing what's there. */
  loadSample = Effect.fnUntraced(function* (this: LiveSession, project1: number, pad: number, pcm: Pcm, o: Omit<SampleLoad, "pad" | "pcm">) {
    const r = yield* this.loadSamples(project1, [{ ...o, pad, pcm }], `load ${o.source} onto pad ${padLabel(pad)} in project ${project1}`);
    return { ...r.pads[0]!, change: r.change };
  });

  /** Put several sounds onto pads as one change (one undo puts them all back). */
  loadSamples = Effect.fnUntraced(function* (this: LiveSession, project1: number, items: SampleLoad[], label?: string) {
    if (!items.length) return yield* new Problem({ message: "nothing to load" });
    const pads = items.map((i) => i.pad);
    const twice = pads.find((p, i) => pads.indexOf(p) !== i);
    if (twice !== undefined) return yield* new Problem({ message: `pad ${padLabel(twice)} is listed twice` });
    const instruments = items.filter((i) => i.instrument);
    if (instruments.length && this.firmware === "stock") return yield* new Problem({ message: "DOOM OS instruments need DOOM OS, and 404-agent is set to stock firmware. If the 404 does run DOOM OS: `404-agent config set firmware doomos`" });
    yield* attempt(() => projectDir(project1));
    const had = yield* this.instrumentsOn(project1, pads);
    const keys = yield* attempt(() => this.padKeys(project1, pads, had.size > 0 || instruments.length > 0));
    const load = Effect.gen({ self: this }, function* () {
      const c = yield* this.requireClient();
      const loaded = yield* c.inProject(project1, Effect.forEach(items, (o) => loadOne(c, project1, o)));
      if (!had.size && !instruments.length) return loaded.map((p) => ({ ...p, linked: undefined }));
      yield* changeInstruments(c, project1, new Map(items.map((i) => [i.pad, i.instrument ? { ...i.instrument, pad: i.pad } : null])));
      const linked = instruments.length ? yield* linkedPads(c, project1, instruments.map((i) => i.pad)) : new Set<number>();
      if (linked.size) this.sawDoomos = true;
      return loaded.map((p, k) => ({ ...p, linked: items[k]!.instrument ? linked.has(items[k]!.pad) : undefined }));
    });
    const r = yield* this.change(label ?? `load ${items.length} sounds onto ${items.map((i) => padLabel(i.pad)).join(", ")} in project ${project1}`, keys, load);
    return { pads: r.result, change: r.change };
  });

  readPad = Effect.fnUntraced(function* (this: LiveSession, project1: number, pad: number) {
    yield* this.ensure();
    const on = (yield* this.instrumentsOn(project1, [pad])).get(pad);
    return yield* this.inProject(project1, (c) => Effect.gen(function* () {
      const b = yield* c.readPad(pad);
      return { pad: padLabel(pad), project: project1, ...(on ? { instrument: describeInstrumentOn(on) } : {}), ...(yield* describePad(c, project1, pad, b)) };
    }));
  });

  /** The DOOM OS instruments on a project's pads (default: all of them), as last saved. None if a newer DOOM OS wrote them: the pads still work as samples. */
  instrumentsOn(project1: number, pads?: number[]): Effect.Effect<Map<number, Binding>, UnitError> {
    return Effect.gen({ self: this }, function* () {
      // Stock firmware has none, so it isn't asked.
      if (this.firmware === "stock") return new Map();
      const { instruments } = yield* readInstruments(yield* this.requireClient(), project1).pipe(Effect.catchTag("Problem", () => Effect.succeed({ instruments: [] as Binding[] })));
      return new Map(instruments.filter((i) => i.id && (!pads || pads.includes(i.pad))).map((i) => [i.pad, i]));
    });
  }

  /** Pads of a project as they are now, by pad index. The empty ones are left out. */
  padBlocks(project1: number, pads: number[]): Effect.Effect<Map<number, PadBlock>, UnitError> {
    return Effect.map(this.inProject(project1, (c) => Effect.forEach(pads, (p) => c.readPad(p))), (blocks) => new Map(blocks.filter((b) => !isEmpty(b)).map((b) => [b.pad, b])));
  }

  /** Record what the unit plays for a while, and play pads meanwhile if asked. Times are from the start of the recording. */
  hear(seconds: number, hits: Array<{ pad: string; velocity?: number; atMs?: number }> = []): Effect.Effect<Pcm, UnitError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.ensure();
      yield* this.requireClient();
      const recording = yield* Effect.forkChild(this.fake ? this.fake.record(seconds) : recordUnit(seconds), { startImmediately: true });
      if (hits.length) yield* this.trigger(hits.map((h) => ({ ...h, atMs: (h.atMs ?? 0) + HEAR_LEAD_MS })));
      return yield* Fiber.join(recording);
    });
  }

  /** History keys for all that's on these pads. */
  private padKeys(project1: number, pads: number[], instruments: boolean) {
    return pads.flatMap((p) => [fileKey(smpPath(project1, p)), padKey(project1, p), ...(instruments ? [instrumentKey(project1, p)] : [])]);
  }

  /**
   * Change pads in a way that instruments on them live through. A record holds its pad's name and the size of its sample,
   * so it's written again when those change. `after` says what's on the pads then, by default the same.
   */
  private withInstruments<A>(project1: number, pads: number[], run: (c: Sp404Client) => Effect.Effect<A, UnitError>, after: (had: Map<number, Binding>) => Map<number, Binding | null> = (had) => had) {
    return Effect.map(this.instrumentsOn(project1, pads), (had) => ({
      has: had.size > 0,
      apply: Effect.gen({ self: this }, function* () {
        const c = yield* this.requireClient();
        const out = yield* c.inProject(project1, run(c));
        if (had.size) yield* changeInstruments(c, project1, after(had));
        return out;
      }),
    }));
  }

  editPad = Effect.fnUntraced(function* (this: LiveSession, project1: number, pad: number, edit: PadEdit) {
    if (!Object.keys(edit).length) return yield* new Problem({ message: "nothing to change" });
    const edited = (c: Sp404Client) => Effect.gen(function* () {
      const cur = yield* c.readPad(pad);
      if (isEmpty(cur) && Object.keys(edit).some((k) => k !== "name")) return yield* new Problem({ message: `pad ${padLabel(pad)} is empty: load a sample onto it first` });
      const ch = (yield* smpChannels(c, smpPath(project1, pad))) ?? 2;
      return describeBlock(yield* applyEdit(c, pad, cur, edit, ch), ch);
    });
    const { has, apply } = edit.name === undefined ? { has: false, apply: this.inProject(project1, edited) } : yield* this.withInstruments(project1, [pad], edited);
    const r = yield* this.change(`set ${Object.keys(edit).join(", ")} on pad ${padLabel(pad)} in project ${project1}`, [padKey(project1, pad), ...(has ? [instrumentKey(project1, pad)] : [])], apply);
    return { pad: padLabel(pad), project: project1, settings: r.result, change: r.change };
  });

  /** Truncate / normalize / emphasis (the unit rewrites the sample) or delete the pad's sample. */
  padOperation = Effect.fnUntraced(function* (this: LiveSession, project1: number, pad: number, op: "truncate" | "normalize" | "emphasis" | "delete") {
    yield* attempt(() => projectDir(project1));
    const { has, apply: run } = yield* this.withInstruments(project1, [pad], (c) => Effect.gen(function* () {
      yield* op === "delete" ? c.deletePadSample(pad) : c.padOperation(op, pad);
      return yield* describePad(c, project1, pad, yield* c.readPad(pad));
    }), op === "delete" ? (had) => new Map([...had.keys()].map((p) => [p, null])) : undefined);
    const keys = this.padKeys(project1, [pad], has);
    const r = yield* this.change(`${op} pad ${padLabel(pad)} in project ${project1}`, keys, run);
    return { pad: padLabel(pad), project: project1, op, settings: r.result, change: r.change };
  });

  movePad = Effect.fnUntraced(function* (this: LiveSession, project1: number, src: number, dst: number, mode: "overwrite" | "exchange") {
    yield* attempt(() => projectDir(project1));
    const { has, apply } = yield* this.withInstruments(project1, [src, dst], (c) => c.movePad(src, dst, mode), (had) => {
      const on = (from: number, to: number) => { const i = had.get(from); return i ? { ...i, pad: to } : null; };
      return new Map([[dst, on(src, dst)], [src, mode === "exchange" ? on(dst, src) : null]]);
    });
    const keys = this.padKeys(project1, [src, dst], has);
    const swap = mode === "exchange";
    const r = yield* this.change(`${swap ? "swap" : "move"} pad ${padLabel(src)} ${swap ? "with" : "to"} ${padLabel(dst)} in project ${project1}`, keys, apply);
    return { project: project1, src: padLabel(src), dst: padLabel(dst), mode, change: r.change };
  });

  editProject = Effect.fnUntraced(function* (this: LiveSession, project1: number, { tempoHeard: heard, ...edit }: SettingsEdit & { tempoHeard?: number }) {
    const apply = this.inProject(project1, (c) => Effect.gen(function* () {
      const cur = yield* c.projectSettings(project1);
      const { bank } = yield* c.status();
      const plan = yield* attempt(() => planSettings(cur, heard === undefined ? edit : setTempoHeard(cur, bank, heard, edit)));
      if (plan.params.length) yield* c.setParams(GLOBAL_TARGET, plan.params);
      if (plan.name !== undefined) yield* c.setProjectName(project1, plan.name);
      const settings = yield* c.projectSettings(project1);
      return { settings, tempoNow: tempoHeard(settings, bank) };
    }));
    const what = [...(heard === undefined ? [] : ["tempo"]), ...Object.keys(edit)].join(", ");
    const r = yield* this.change(`set ${what} on project ${project1}`, [projectKey(project1)], apply);
    return { ...r.result, change: r.change };
  });

  /** Change an effect over MIDI CC (BUS 1-4 or INPUT). Versioned with the values we set. */
  setEffect = Effect.fnUntraced(function* (this: LiveSession, target: FxTarget, e: { effect?: number; on?: boolean; ctrl?: Record<string, number> }) {
    const ch = FX_TARGETS[target];
    const apply = Effect.gen({ self: this }, function* () {
      yield* this.requireMidi();
      const next: FxState = { ...this.fx[target], ctrl: { ...this.fx[target]?.ctrl } };
      if (e.effect !== undefined) { yield* this.sendCc(ch, FX_CC.effect, e.effect); next.effect = e.effect; }
      if (e.on !== undefined) { yield* this.sendCc(ch, FX_CC.switch, e.on ? 127 : 0); next.on = e.on; }
      for (const [k, v] of Object.entries(e.ctrl ?? {})) {
        if (!FX_CC.ctrl[k]) return yield* new Problem({ message: `ctrl must be 1-6, got ${k}` });
        yield* this.sendCc(ch, FX_CC.ctrl[k]!, v);
        next.ctrl![k] = v;
      }
      if (!Object.keys(next.ctrl!).length) delete next.ctrl;
      this.fx[target] = next;
      return next;
    });
    const r = yield* this.change(`set ${target} effect ${JSON.stringify(e)}`, [fxKey(target)], apply);
    return { target, midiChannel: ch, known: r.result, change: r.change };
  });

  undo(steps = 1) { return this.walk("undo", steps); }
  redo(steps = 1) { return this.walk("redo", steps); }

  private walk(which: "undo" | "redo", steps: number) {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      const keys = this.history.stacks(steps)[which].flatMap((e) => e.keys);
      this.opts.recorder?.add({ type: "change", call: currentCall(), label: `${which} ${this.history.stacks(steps)[which].map((e) => e.label).join(", ") || "nothing"}`, keys });
      const r = yield* this.changingUnit(keys, this.history[which](steps));
      if (r.length) this.events.push({ type: "agent", action: which, detail: r.map((x) => ({ id: x.id, label: x.label })) });
      return r;
    }));
  }

  /** Let go of the unit, once a change under way is finished. start() opens it again. */
  close(): Effect.Effect<void> {
    return Effect.uninterruptible(Effect.gen({ self: this }, function* () {
      // Not waited for: if it's connecting, that's the next line.
      this.keeper?.interruptUnsafe();
      this.keeper = null;
      if (this.connecting) yield* Deferred.await(this.connecting);
      yield* this.stopRendering();
      yield* this.history.settled();
      yield* this.ports.withPermit(Effect.gen({ self: this }, function* () {
        this.fake?.stopPlayer();
        yield* this.stop();
        yield* Effect.forEach([...this.releasing], Fiber.await, { discard: true });
        const open = [this.midiPort, this.serial];
        this.midiPort = this.serial = null;
        for (const o of open) if (o) yield* Scope.close(o.scope, Exit.void);
      }));
    }));
  }
}

export interface SampleLoad {
  pad: number; pcm: Pcm; name: string; bpm?: number; edit?: PadEdit; source: string;
  /** Put this DOOM OS instrument on the pad. `pcm` is then what's under it. */
  instrument?: InstrumentSettings;
  /** Give the pad all of this pad's settings, for a copy of it. */
  like?: PadBlock;
}

const patternPath = (project1: number, slot: number) => `${projectDir(project1)}/PTN/${patternFileName(slot)}`;

const describePad = (c: Sp404Client, project1: number, pad: number, b: PadBlock) =>
  isEmpty(b) ? Effect.succeed(describeBlock(b, null)) : Effect.map(smpChannels(c, smpPath(project1, pad)), (ch) => describeBlock(b, ch));

/** Apply an edit to a pad, returning it as the unit then reports it. */
const applyEdit = Effect.fnUntraced(function* (c: Sp404Client, pad: number, cur: PadBlock, edit: PadEdit, channels: number): Effect.fn.Return<PadBlock, UnitError> {
  const plan = yield* attempt(() => planEdit(cur, edit, channels));
  if (plan.params.length) yield* c.setParams(pad, plan.params);
  if (plan.name !== undefined) yield* c.setPadName(pad, plan.name);
  return yield* c.readPad(pad);
});

const loadOne = Effect.fnUntraced(function* (c: Sp404Client, project1: number, o: SampleLoad) {
  const path = smpPath(project1, o.pad);
  const smp = yield* attempt(() => pcmToSmp(o.pcm));
  const before = yield* c.readPad(o.pad);
  // Keep the pad's settings when replacing a sample; start fresh on an empty pad.
  const block = o.like ? { pad: o.pad, body: o.like.body.slice() } : yield* attempt(() => newSampleBlock(o.pad, smp.length, o.name, { bpm: o.bpm, keep: isEmpty(before) ? undefined : before }));
  const loaded = yield* c.loadSample(o.pad, path, smp, block);
  // The unit takes chop points and a few others one by one.
  if (o.like) {
    const { params } = yield* attempt(() => diffBlocks(loaded, block, o.pcm.channels));
    if (params.length) yield* c.setParams(o.pad, params);
  }
  const after = o.edit && Object.keys(o.edit).length ? yield* applyEdit(c, o.pad, loaded, o.edit, o.pcm.channels) : loaded;
  return { pad: padLabel(o.pad), project: project1, seconds: Math.round((pcmFrames(o.pcm) / 48000) * 1000) / 1000, channels: o.pcm.channels, settings: describeBlock(after, o.pcm.channels) };
});

export const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
