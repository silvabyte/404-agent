/**
 * An in-memory SP-404MKII for tests and `--fake` demo mode. It speaks the same serial
 * framing and file API as the unit (as documented by SparkyMK2's RE notes), keeps a small
 * filesystem for both volumes, reports status, and emits pad hits over a fake MIDI port.
 * It is a model of the protocol, not of Roland's firmware: behaviour on real hardware wins.
 */
import { encodeStatus, ID_BANK, ID_PAD, RENDER_BEGIN, RENDER_END, RENDER_PATTERN, type DeviceStatus } from "../protocol/control";
import { ADDR_DEVICE, CH_CONTROL, CH_FILE, Deframer, encodeMessage, longMessage, shortMessage, type Message } from "../protocol/frame";
import { CHUNK, CMD_REQUEST, dataReply, DEVICE_ROOT, encodeDirEntry, encodeStat, Op, parseRequest, statusReply } from "../protocol/fileapi";
import { encodeLength, encodeSeptets, FLAG_LAST } from "../protocol/septet";
import { buildChain } from "../formats/chain";
import { noteToPad, padToNote, type MidiMapOptions } from "../midi/map";
import { MidiParser, noteOff, noteOn } from "../midi/parse";
import { buildPadconf } from "../formats/padconf";
import { blockFromPadconf, blockName, blockToPadconf, emptyBlock, framesToBytes, ID_END, ID_LOOP_TOP, ID_START, IMPORT_BLOCK_LEN, newSampleBlock, rawName, sampleBytes, setName, settleTempo, setWord, wordForParam, word, type PadBlock } from "../formats/padblock";
import { bindingsPath, buildBindings, parseBindings, type Bindings } from "../formats/bindings";
import { decodeSettings, tempoHeard, encodeSettings, encodeSettingsReply, newProject, ID_BANK_PROTECT, ID_BANK_TEMPO, ID_BANK_VOLUME, ID_TEMPO, ID_TEMPO_SELECT, SETTINGS_WORDS } from "../formats/project";
import { patternFileName, projectDir } from "../formats/pads";
import { buildPattern, info, notes, parsePattern, PPQ, semitonesOf, serializePattern } from "../formats/pattern";
import { buildSmpHeader } from "../formats/smp";
import { Effect } from "effect";
import { encodeWav, RATE, type Pcm } from "../audio/pcm";
import { loopLength, loopSample, type Loop } from "../audio/play";
import { rootNote } from "../doomos/instruments";
import { noteHz } from "../formats/notes";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Transport } from "./transport";
import type { MidiPort } from "../midi/io";

type FileHandle = { path: string; pos: number; writable: boolean; batch: number };
type DirHandle = { entries: Array<{ name: string; isDir: boolean }>; idx: number };

export interface FakeOptions {
  /** Split device output into random small chunks, as USB transfers do. */
  fragment?: boolean;
  /** Simulate DOOM OS: an extra (placeholder) data file in each populated project. */
  doomos?: boolean;
  /** Send pad notes on the fake USB MIDI port (the unit's "PAD Note Out"). */
  padNoteOut?: boolean;
  midiMap?: MidiMapOptions;
  seed?: boolean;
  /** How many status polls it takes to load a project's samples after switching to it, as a real unit takes a second. Default 0. */
  slowLoad?: number;
  /** A pad is deleted only after it was read this many times, though the unit said it was done. */
  slowDelete?: number;
  /** MIDI EXT SRC on TOGGLE: each note switches EXT SOURCE. Otherwise it's on while the note is (GATE). */
  extToggles?: boolean;
}

/** Add a short tone to a stereo recording. */
function addTone(samples: Int16Array, start: number, hz: number) {
  for (let i = 0; i < RATE / 4 && start + i < samples.length / 2; i++) {
    const v = Math.round(8000 * Math.exp(-i / 6000) * Math.sin((2 * Math.PI * hz * i) / RATE));
    samples[(start + i) * 2]! += v; samples[(start + i) * 2 + 1]! += v;
  }
}

export class FakeSp404 {
  /** key: "dev:<path>" or "sd:<path>" */
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>(["dev:", "sd:"]);
  status: DeviceStatus = { project: 0, bank: 0, pad: 0, position: null, workingMode: 0 };
  writesSeen: string[] = [];
  /** File bytes sent to the host. */
  bytesRead = 0;
  private handles = new Map<number, FileHandle | DirHandle>();
  private hitAt = 0;
  private deframer = new Deframer();
  private listeners: Array<(b: Uint8Array) => void> = [];
  private midiListeners: Array<(b: Uint8Array) => void> = [];
  midiReceived: Uint8Array[] = [];
  /** Pads sounded by incoming MIDI (what the host played on the unit). */
  padsPlayedByHost: number[] = [];
  connected = false;
  private midiIn = new MidiParser();
  /** The simulated player's pending timers: its next hits and its next bar. */
  private player = new Set<ReturnType<typeof setTimeout>>();
  /** Live state of the current project (the unit keeps it in memory; PADCONF.BIN is saved on project switch). */
  private live: { project: number; pads: PadBlock[]; words: number[]; name: string } | null = null;
  /** Control commands received, as hex strings of their first byte (for tests). */
  controlSeen: number[] = [];

  constructor(private opts: FakeOptions = {}) {
    if (opts.seed !== false) seedDemo(this, !!opts.doomos);
  }

  // ---- keeping the simulated unit between runs ----

  /** Save the whole simulated unit to a folder (files as files, plus unit.json), so `--fake` keeps its state. */
  saveTo(dir: string): void {
    this.saveLive();
    const tmp = `${dir}.saving-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "files"), { recursive: true });
    for (const [k, v] of this.files) {
      const p = join(tmp, "files", k.replace(":", "/"));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, v);
    }
    writeFileSync(join(tmp, "unit.json"), JSON.stringify({ dirs: [...this.dirs], status: { ...this.status, position: null } }, null, 1) + "\n");
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
  }

  /** Whether a file is open on the simulated unit (a read or write is under way). */
  get busy(): boolean { return this.handles.size > 0; }

  /** A hash of everything saveTo would save, to skip saving when nothing changed. */
  fingerprint(): string {
    this.saveLive();
    let h = Bun.hash(JSON.stringify({ dirs: [...this.dirs].sort(), status: { ...this.status, position: null } }));
    for (const k of [...this.files.keys()].sort()) h = Bun.hash(this.files.get(k)!, Bun.hash(k, h));
    return String(h);
  }

  /** Take over another simulated unit's storage and selection (what another process saved). */
  adopt(other: FakeSp404): void {
    this.files = other.files;
    this.dirs = other.dirs;
    this.status = { ...other.status, position: null };
    this.live = null;
    this.loading = null;
  }

  /** A simulated unit saved with saveTo, or null if there isn't one. */
  static loadFrom(dir: string, opts: FakeOptions = {}): FakeSp404 | null {
    const meta = join(dir, "unit.json");
    if (!existsSync(meta)) return null;
    const unit = new FakeSp404({ ...opts, seed: false });
    const m = JSON.parse(readFileSync(meta, "utf8")) as { dirs: string[]; status: DeviceStatus };
    unit.dirs = new Set(m.dirs);
    unit.status = { ...unit.status, ...m.status, position: null };
    const root = join(dir, "files");
    const walk = (rel: string) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else unit.putFile(r.replace("/", ":"), new Uint8Array(readFileSync(join(root, r))));
      }
    };
    if (existsSync(root)) walk("");
    return unit;
  }

  // ---- filesystem helpers ----
  private key(remote: string): string {
    if (remote.startsWith(DEVICE_ROOT)) return "dev:" + remote.slice(DEVICE_ROOT.length).replace(/^\/+/, "").replace(/\/+$/, "");
    return "sd:" + remote.replace(/^\/+/, "").replace(/\/+$/, "");
  }

  putFile(key: string, data: Uint8Array) {
    this.files.set(key, data);
    const [vol, path] = key.split(/:(.*)/s) as [string, string];
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) this.dirs.add(`${vol}:${parts.slice(0, i).join("/")}`);
  }

  private list(dirKey: string) {
    const prefix = dirKey.endsWith(":") ? dirKey : dirKey + "/";
    const names = new Map<string, boolean>();
    for (const k of [...this.files.keys(), ...this.dirs]) {
      if (!k.startsWith(prefix) || k === dirKey) continue;
      const rest = k.slice(prefix.length);
      if (!rest) continue;
      const [first, ...more] = rest.split("/");
      names.set(first!, more.length > 0 || this.dirs.has(prefix + first));
    }
    return [{ name: ".", isDir: true }, { name: "..", isDir: true }, ...[...names].sort().map(([name, isDir]) => ({ name, isDir }))];
  }

  // ---- transport ----
  connect(): Transport {
    this.needsCable();
    this.connected = true;
    this.deframer = new Deframer();
    const cable = this.cable;
    return {
      onLost: (cb) => { if (cable === this.cable) this.lostListeners.push(cb); else cb("unplugged"); },
      write: (b) => {
        if (!this.connected || cable !== this.cable) throw new Error("the port is gone");
        this.deframer.push(b);
        for (const m of this.deframer.drain()) this.handle(m);
      },
      onData: (cb) => { this.listeners.push(cb); },
      close: async () => {
        // Closing a port that's gone does nothing to the one opened since.
        if (cable !== this.cable) return;
        this.connected = false; this.listeners = []; this.lostListeners = [];
      },
    };
  }

  private lostListeners: Array<(why: string) => void> = [];
  private midiLostListeners: Array<(why: string) => void> = [];
  /** Which plugging-in this is. Ports opened before it are dead. */
  private cable = 1;
  plugged = true;

  /** Pull the cable out, serial and MIDI both. What's on the unit stays. */
  unplug(): void {
    this.plugged = this.connected = false;
    this.cable++;
    this.handles.clear();
    this.listeners = []; this.midiListeners = [];
    for (const l of [...this.lostListeners.splice(0), ...this.midiLostListeners.splice(0)]) l("unplugged");
  }

  /** Put the cable back in. */
  plug(): void { this.plugged = true; }

  private needsCable() { if (!this.plugged) throw new Error("the simulated unit is unplugged"); }

  /** A fake USB MIDI port for the unit (input = what the unit sends). */
  midiPort(): MidiPort {
    this.needsCable();
    const cable = this.cable;
    return {
      name: "SP-404MKII (fake)",
      onMessage: (cb) => { this.midiListeners.push(cb); },
      onLost: (cb) => { if (cable === this.cable) this.midiLostListeners.push(cb); else cb("unplugged"); },
      send: (b) => {
        if (cable !== this.cable) throw new Error("the port is gone");
        this.midiReceived.push(b);
        // The unit sounds pads it receives notes for; it does not echo them back as PAD Note Out.
        for (const ev of this.midiIn.push(b)) {
          if (ev.type !== "noteon" && ev.type !== "noteoff") continue;
          const p = noteToPad(ev.channel, ev.note, this.opts.midiMap), on = ev.type === "noteon" && ev.velocity > 0;
          if (p?.kind === "ext-source") this.extSource = this.opts.extToggles ? this.extSource !== on : on;
          if (!on) continue;
          if (p?.kind === "pad") { this.sound(p.pad); this.padsPlayedByHost.push(p.pad); }
        }
      },
      close: async () => { if (cable === this.cable) this.midiListeners = this.midiLostListeners = []; },
    };
  }

  /** The EXT SOURCE button. What the computer plays into the unit is only heard while it's on. */
  extSource = false;
  /** Sound from the computer, and when it came. */
  private fromUsb: Array<{ at: number; until: number; loop: Loop }> = [];

  /** Play a sound into the unit's USB input. */
  readonly play = (loop: Loop): Effect.Effect<void> => Effect.suspend(() => {
    const ms = (loopLength(loop) / loop.sound.channels / loop.sound.rate) * 1000, heard = { at: Date.now(), until: Date.now() + ms, loop };
    if (this.extSource) this.fromUsb.push(heard);
    return Effect.ensuring(Effect.sleep(ms), Effect.sync(() => { heard.until = Math.min(heard.until, Date.now()); }));
  });

  /** A pattern as the unit's own sequencer plays it: a tone for each note, at its pitch. */
  private rendered(slot: number, file: Uint8Array): Pcm {
    const pattern = parsePattern(file);
    const s = this.state(), settings = decodeSettings(this.status.project + 1, s.words, s.name);
    const perTick = (RATE * 60) / tempoHeard(settings, slot >> 4).bpm / PPQ;
    const samples = new Int16Array(Math.round(info(pattern).endTick * perTick) * 2);
    for (const n of notes(pattern)) addTone(samples, Math.round(n.tick * perTick), noteHz((this.noteOf(n.pad) ?? 69) + (semitonesOf(n.pitch) ?? 0)));
    return { rate: RATE, channels: 2, samples };
  }

  /** Write a file to the host, as the unit does with what it rendered: the start of it, then the header again. */
  private writeToHost(bytes: Uint8Array) {
    const ask = (op: number, arg: number[], tail: Uint8Array) => this.reply(Uint8Array.from([0xf0, 0x41, 0x7a, CMD_REQUEST, op, ...encodeSeptets(0), ...arg, ...tail, 0xf7]));
    const write = (b: Uint8Array) => ask(Op.Write, encodeLength(b.length, FLAG_LAST), b);
    write(new Uint8Array(44));
    for (let o = 44; o < bytes.length; o += CHUNK) write(bytes.slice(o, o + CHUNK));
    ask(Op.Seek, encodeSeptets(0), Uint8Array.of(0));
    write(bytes.slice(0, 44));
  }

  private lastPoll = 0;
  private renderTimer: ReturnType<typeof setInterval> | null = null;

  /** Render in real time, and only while the host keeps polling. */
  private render(slot: number) {
    const done = (result: number) => this.ctl([0x39, slot & 0xff, slot >> 8, RENDER_PATTERN & 0xff, RENDER_PATTERN >> 8, 0, 0, result & 0xff, result >> 8]);
    const file = this.files.get(`${this.projectKey(this.status.project)}/PTN/${patternFileName(slot)}`);
    if (!file) return done(1002);
    const sound = this.rendered(slot, file);
    let left = (sound.samples.length / 2 / RATE) * 1000;
    this.renderTimer = setInterval(() => {
      if (Date.now() - this.lastPoll > 3500 || (left -= 100) > 0) return;
      this.endRender();
      this.writeToHost(encodeWav(sound));
      done(0);
    }, 100);
  }
  private endRender() { if (this.renderTimer) clearInterval(this.renderTimer); this.renderTimer = null; }

  /** When pads were played, for recordings. */
  readonly played: Array<{ at: number; pad: number }> = [];

  /** What a recording of the unit's output has: a tone for each pad played, at the note its instrument plays, or 440 Hz. */
  record(seconds: number): Effect.Effect<Pcm> {
    return Effect.suspend(() => {
      const from = Date.now();
      return Effect.andThen(Effect.sleep(seconds * 1000), Effect.sync(() => {
        const samples = new Int16Array(Math.round(seconds * RATE) * 2);
        for (const { at, pad } of this.played) {
          if (at >= from) addTone(samples, Math.round(((at - from) / 1000) * RATE), noteHz(this.noteOf(pad) ?? 69));
        }
        for (const { at, until, loop } of this.fromUsb) {
          const first = Math.round(((at - from) / 1000) * RATE) * 2, end = Math.min(samples.length, Math.round(((until - from) / 1000) * RATE) * 2);
          for (let i = Math.max(0, first); i < end; i++) samples[i]! += loopSample(loop, i - first);
        }
        return { rate: RATE, channels: 2, samples };
      }));
    });
  }

  private noteOf(pad: number): number | null {
    const file = this.files.get(`dev:${bindingsPath(this.status.project + 1)}`);
    const i = file && parseBindings(file).instruments.find((x) => x.pad === pad && x.id);
    return i ? rootNote(i.type, i.settings) : null;
  }

  private sound(pad: number) {
    this.played.push({ at: Date.now(), pad });
    this.status = { ...this.status, bank: Math.floor(pad / 16), pad: pad % 16 };
    this.hitAt = Date.now();
  }

  /** Simulate someone hitting a pad on the unit. */
  hit(pad: number, velocity = 100) {
    this.sound(pad);
    // With a host connected the unit sends its settings with each hit (01-transport.md).
    if (this.connected) this.sendSettings(this.status.project);
    if (this.opts.padNoteOut !== false) {
      const [ch, note] = padToNote(pad, this.opts.midiMap);
      for (const l of this.midiListeners) l(noteOn(ch, note, velocity));
      setTimeout(() => { for (const l of this.midiListeners) l(noteOff(ch, note)); }, 60);
    }
  }

  /**
   * Simulate a player: a boom-bap loop at `bpm` with a fixed velocity and hi-hats rushed by
   * about 18 ms, so there is something recognisable to analyse.
   */
  startPlayer(bpm = 90) {
    this.stopPlayer();
    const p16 = 60000 / bpm / 4;
    const groove: Array<[number, number, number]> = [[0, 0, 0], [4, 1, 0], [10, 0, 0], [12, 1, 0], ...[0, 2, 4, 6, 8, 10, 12, 14].map((st) => [st, 2, -18] as [number, number, number])];
    // Each bar is planned this long before its downbeat, so a hat rushed ahead of the downbeat isn't already late.
    const lead = 50;
    const t0 = Date.now() + lead;
    const later = (at: number, act: () => void) => {
      const timer = setTimeout(() => { this.player.delete(timer); act(); }, Math.max(0, at - Date.now()));
      this.player.add(timer);
    };
    let bar = 0;
    const playBar = () => {
      const barStart = t0 + bar * 16 * p16;
      for (const [step, pad, skew] of groove) {
        const at = barStart + step * p16 + skew + (Math.random() - 0.5) * 8;
        later(at, () => this.hit(pad, 100));
      }
      bar++;
      later(t0 + bar * 16 * p16 - lead, playBar);
    };
    playBar();
  }

  stopPlayer() {
    for (const timer of this.player) clearTimeout(timer);
    this.player.clear();
  }

  private out(m: Message) {
    const bytes = encodeMessage(m);
    const deliver = (b: Uint8Array) => queueMicrotask(() => { for (const l of this.listeners) l(b); });
    if (!this.opts.fragment) return deliver(bytes);
    for (let o = 0; o < bytes.length; ) {
      const n = 1 + Math.floor(Math.random() * 9);
      deliver(bytes.slice(o, o + n));
      o += n;
    }
  }

  private reply(payload: Uint8Array) {
    this.out(longMessage(CH_FILE, payload, ADDR_DEVICE));
  }

  private currentStatus(): DeviceStatus {
    const elapsed = Date.now() - this.hitAt;
    const position = this.hitAt && elapsed < 1500 ? Math.floor(elapsed * 48) : null;
    return { ...this.status, position };
  }

  private handle(m: Message) {
    if (m.channel === CH_CONTROL) return this.handleControl(m.payload);
    if (m.channel !== CH_FILE) return;
    let r;
    try { r = parseRequest(m.payload); } catch { return; }
    const path = () => new TextDecoder().decode(r.tail).replace(/\0.*$/s, "");
    const newHandle = (h: FileHandle | DirHandle) => { let n = 1; while (this.handles.has(n)) n++; this.handles.set(n, h); return n; };
    switch (r.op) {
      case Op.Open: {
        const k = this.key(path());
        const writable = (r.first & 0x2) !== 0;
        if (!writable && !this.files.has(k)) return this.reply(statusReply(-1, 2));
        if (writable) { this.putFile(k, new Uint8Array(0)); this.writesSeen.push(k); }
        return this.reply(statusReply(newHandle({ path: k, pos: 0, writable, batch: 0 }), 2));
      }
      case Op.Close: case Op.CloseDir:
        return this.reply(statusReply(this.handles.delete(r.first) ? 0 : -1, 0));
      case Op.Read: {
        const h = this.handles.get(r.first) as FileHandle | undefined;
        if (!h || !("pos" in h)) return this.reply(statusReply(-1, 9));
        const data = this.files.get(h.path)!.slice(h.pos, h.pos + r.second);
        h.pos += data.length;
        this.bytesRead += data.length;
        if (data.length === 0) return this.reply(dataReply(r.first, data, true));
        for (let o = 0; o < data.length; o += CHUNK) this.reply(dataReply(r.first, data.slice(o, o + CHUNK), o + CHUNK >= data.length));
        return;
      }
      case Op.Write: {
        const h = this.handles.get(r.first) as FileHandle | undefined;
        if (!h || !("pos" in h) || !h.writable) return this.reply(statusReply(-1, 9));
        const old = this.files.get(h.path)!;
        const next = new Uint8Array(Math.max(old.length, h.pos + r.tail.length));
        next.set(old); next.set(r.tail, h.pos);
        this.files.set(h.path, next);
        h.pos += r.tail.length; h.batch += r.tail.length;
        if (r.secondHigh & (FLAG_LAST >> 4)) { const n = h.batch; h.batch = 0; this.reply(statusReply(n, 0)); }
        return;
      }
      case Op.Seek: {
        const h = this.handles.get(r.first) as FileHandle | undefined;
        if (!h || !("pos" in h)) return this.reply(statusReply(-1, 9));
        h.pos = r.second;
        return this.reply(statusReply(h.pos, 0));
      }
      case Op.Stat: {
        const k = this.key(path());
        if (this.files.has(k)) return this.reply(dataReply(0, encodeStat(this.files.get(k)!.length, false)));
        if (this.dirs.has(k)) return this.reply(dataReply(0, encodeStat(0, true)));
        return this.reply(statusReply(-1, 2));
      }
      case Op.OpenDir:
        return this.reply(statusReply(newHandle({ entries: this.list(this.key(path())), idx: 0 }), 8));
      case Op.ReadDir: {
        const h = this.handles.get(r.first) as DirHandle | undefined;
        if (!h || !("entries" in h) || h.idx >= h.entries.length) return this.reply(statusReply(-1, 0));
        const e = h.entries[h.idx++]!;
        return this.reply(dataReply(0, encodeDirEntry(e.name, e.isDir)));
      }
      case Op.Unlink: {
        const k = this.key(path());
        if (this.files.delete(k)) this.writesSeen.push(`unlink ${k}`);
        else return this.reply(statusReply(-1, 2));
        return this.reply(statusReply(0, 0));
      }
      case Op.Mkdir: {
        const k = this.key(path());
        if (this.dirs.has(k)) return this.reply(statusReply(-1, 17));
        this.dirs.add(k);
        return this.reply(statusReply(0, 0));
      }
      default:
        return this.reply(statusReply(-1, 22));
    }
  }
  // ---- channel 5: live project state ----

  private projectKey(project0: number) {
    return `dev:${projectDir(project0 + 1)}`;
  }

  /** The current project's live state, loaded from its PADCONF.BIN the first time. */
  private state() {
    const project = this.status.project;
    if (this.live?.project !== project) {
      this.live = this.saved(project);
      if (this.opts.doomos) this.linkInstruments(this.live.pads);
    }
    return this.live!;
  }

  /** A project whose samples aren't loaded yet: its pads read as empty, and what's put on them is lost. */
  private loading: { polls: number; pads: PadBlock[] } | null = null;

  /** Leave the project and open another, as the unit does whoever asks for it. */
  openProject(project0: number, bank = this.status.bank) {
    this.saveLive();
    this.live = null;
    this.status = { ...this.status, project: project0, bank };
    this.loading = { polls: this.opts.slowLoad ?? 0, pads: Array.from({ length: 160 }, (_, k) => emptyBlock(k)) };
    if (!this.loading.polls) this.finishLoading();
  }

  private finishLoading() {
    this.loading = null;
    this.live = null;
    this.state();
    this.tellLoaded();
  }

  private tellLoaded() { if (this.connected) this.ctl([0x1a, this.status.project, 0, 0, 0]); }

  /**
   * DOOM OS, when it opens a project: a record in its instrument file belongs to a pad if the pad has a sample of that
   * size and name. New ones (ID 0) get an ID, and the file is written again.
   */
  private linkInstruments(pads: PadBlock[]) {
    const key = `dev:${bindingsPath(this.status.project + 1)}`, file = this.files.get(key);
    if (!file) return;
    let known: Bindings;
    try { known = parseBindings(file); } catch { return; }
    let next = Math.max(0, ...known.instruments.map((i) => i.id)), wrote = false;
    for (const i of known.instruments) {
      const b = pads[i.pad]!;
      if (i.id || sampleBytes(b) !== i.sampleBytes || !Buffer.from(rawName(b)).equals(Buffer.from(i.name))) continue;
      i.id = ++next;
      wrote = true;
    }
    if (wrote) this.files.set(key, buildBindings(known));
  }

  /** A project as its PADCONF.BIN has it. */
  private saved(project: number) {
    const conf = this.files.get(`${this.projectKey(project)}/PADCONF.BIN`);
    const words = new Array<number>(SETTINGS_WORDS).fill(0);
    let name = `PROJECT_${String(project + 1).padStart(2, "0")}`;
    if (conf) {
      const v = new DataView(conf.buffer, conf.byteOffset, conf.byteLength);
      for (let i = 0; i < SETTINGS_WORDS; i++) words[i] = v.getUint32(0x10 + 4 * i, false);
      name = new TextDecoder("latin1").decode(conf.slice(0x80, 0xa0)).trimEnd();
    } else {
      encodeSettings(newProject(project + 1), words).forEach((w, i) => (words[i] = w));
    }
    // A pad whose sample is gone is empty.
    const pads = Array.from({ length: 160 }, (_, k) => (conf && this.files.has(this.smpKey(project, k)) ? settleTempo(blockFromPadconf(conf, k)) : emptyBlock(k)));
    return { project, pads, words, name };
  }

  /** Persist live state to PADCONF.BIN, as the unit does when it leaves a project. */
  private saveLive() {
    const l = this.live;
    if (!l || this.loading) return;
    const key = `${this.projectKey(l.project)}/PADCONF.BIN`;
    const was = this.saved(l.project);
    const used = l.pads.some((b) => word(b, 0) !== 0) || this.files.has(key) || l.name !== was.name || l.words.some((w, i) => w !== was.words[i]);
    if (!used) return;
    // A pad that was deleted is no reason to save: the file keeps it, as on a real one.
    const same = l.name === was.name && l.words.every((w, i) => w === was.words[i]) && l.pads.every((b, k) => Buffer.from(b.body).equals(Buffer.from(was.pads[k]!.body)));
    if (this.files.has(key) && same) return;
    const conf = this.files.get(key)?.slice() ?? buildPadconf({ name: l.name, tempo: 90, padNames: [] });
    const v = new DataView(conf.buffer);
    l.words.forEach((w, i) => v.setUint32(0x10 + 4 * i, w >>> 0, false));
    conf.set(new TextEncoder().encode(l.name.padEnd(32, " ").slice(0, 32)), 0x80);
    for (const b of l.pads) blockToPadconf(conf, b);
    this.putFile(key, conf);
  }

  /** Drop live state so the next access reloads PADCONF.BIN (a project reload). */
  reloadProject() {
    this.live = null;
  }

  smpKey(project0: number, pad: number) {
    return `${this.projectKey(project0)}/SMPL/BANK${Math.floor(pad / 16) + 1}-${String((pad % 16) + 1).padStart(2, "0")}.SMP`;
  }

  private deleting = new Map<number, number>();

  private deletePad(pad: number) {
    this.deleting.delete(pad);
    this.files.delete(this.smpKey(this.status.project, pad));
    this.state().pads[pad] = emptyBlock(pad);
    this.tellLoaded();
  }

  private channelsOf(pad: number): number {
    const f = this.files.get(this.smpKey(this.status.project, pad));
    return f && f.length >= 16 ? new DataView(f.buffer, f.byteOffset).getUint32(12, false) || 2 : 2;
  }

  /** Pad block as the unit would report it. */
  padBlock(pad: number): PadBlock {
    return (this.loading ?? this.state()).pads[pad]!;
  }

  private ctl(payload: number[] | Uint8Array) {
    const p = Uint8Array.from(payload);
    this.out(p.length <= 7 ? shortMessage(CH_CONTROL, p, ADDR_DEVICE) : longMessage(CH_CONTROL, p, ADDR_DEVICE));
  }

  private handleControl(p: Uint8Array) {
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const pad16 = () => v.getUint16(1, true);
    this.controlSeen.push(p[0]!);
    switch (p[0]) {
      case 0xfe:
        this.lastPoll = Date.now();
        if (this.loading && --this.loading.polls <= 0) this.finishLoading();
        return this.out(longMessage(CH_CONTROL, encodeStatus(this.currentStatus()), ADDR_DEVICE));
      case 0x9a: {
        this.ctl([0x1a, 0x00]);
        return this.openProject(p[1]!);
      }
      case 0xfd: {
        this.sendSettings(p[1]!);
        for (let i = 0; i < 16; i++) this.ctl([0x35, i, ...new TextEncoder().encode(i === this.status.project ? this.state().name : `PROJECT_${String(i + 1).padStart(2, "0")}`)]);
        return;
      }
      case 0x9e: {
        const reads = this.deleting.get(pad16());
        if (reads !== undefined) (reads > 0 ? this.deleting.set(pad16(), reads - 1) : this.deletePad(pad16()));
        return this.ctl([0x1e, ...p.slice(1, 3), ...this.padBlock(pad16()).body]);
      }
      case 0x01: {
        const id = p[1]!, target = v.getUint16(3, true), value = v.getInt32(5, true);
        if (target === 0xffff) this.setGlobal(id, value);
        else {
          const b = this.padBlock(target);
          const k = wordForParam(id);
          if (k !== undefined) {
            const ch = this.channelsOf(target);
            const stored = id === ID_START || id === ID_END || id === ID_LOOP_TOP ? framesToBytes(value, ch) : id === 0x6b && value ? 0x7fffffff : value;
            setWord(b, k, stored);
          }
        }
        return this.ctl(p);
      }
      case 0x02: {
        const name = new TextDecoder().decode(p.slice(3));
        setName(this.padBlock(pad16()), name);
        return this.ctl([...p.slice(0, 3), ...new TextEncoder().encode(name.padEnd(24, " ").slice(0, 24))]);
      }
      case 0x35: {
        this.state().name = new TextDecoder().decode(p.slice(2)).trimEnd();
        return this.ctl(p);
      }
      case 0x91: {
        const pad = pad16();
        if (p[3] === 0) {
          this.ctl([0x11, 0x00]);
          if (this.opts.slowDelete) this.deleting.set(pad, this.opts.slowDelete);
          else this.deletePad(pad);
        }
        return this.ctl([0x11, 0x00]);
      }
      case 0x9d: return this.ctl([0x1d, 0x00]);
      case 0x1e: {
        if (p.length < IMPORT_BLOCK_LEN) return;
        const pad = pad16();
        this.pendingBlock = { pad, head: p.slice(3, IMPORT_BLOCK_LEN) };
        return;
      }
      case 0x9f: {
        const pad = pad16();
        const smp = this.files.get(this.smpKey(this.status.project, pad));
        if (this.pendingBlock?.pad === pad && smp) {
          const b = this.padBlock(pad);
          b.body.set(this.pendingBlock.head, 0);
          for (let i = 0; i < 16; i++) setWord(b, 49 + i, -1);
        }
        this.pendingBlock = null;
        return this.ctl([0x1f, ...p.slice(1, 3), smp ? 0 : 1]);
      }
      case 0x98: return this.editSample(pad16(), "truncate", 0x18);
      case 0xa3: return this.editSample(pad16(), "normalize", 0x23);
      case 0xa9: return this.editSample(pad16(), "emphasis", 0x29);
      case 0x95: {
        const src = pad16(), dst = v.getUint16(3, true), mode = v.getUint16(5, true);
        const l = this.state();
        const ks = this.smpKey(l.project, src), kd = this.smpKey(l.project, dst);
        const fs = this.files.get(ks), fd = this.files.get(kd);
        const bs = l.pads[src]!, bd = l.pads[dst]!;
        this.files.delete(ks); this.files.delete(kd);
        if (fs) this.putFile(kd, fs);
        if (mode === 1 && fd) this.putFile(ks, fd);
        l.pads[dst] = { pad: dst, body: bs.body };
        l.pads[src] = mode === 1 ? { pad: src, body: bd.body } : emptyBlock(src);
        this.ctl([0x15, 0x00]);
        return this.tellLoaded();
      }
      // DOOM OS plays the pad that was selected before this selects another. So a 404 with it did, on 2026-12-30.
      case 0x8e: { const pad = pad16(); this.sound(this.opts.doomos ? this.status.bank * 16 + this.status.pad : pad); this.status = { ...this.status, bank: pad >> 4, pad: pad & 15 }; return this.ctl([0x0e, ...p.slice(1, 3), 0x00]); }
      case 0x8f: return this.ctl([0x0f, ...p.slice(1, 3), 0x00]);
      case 0xb8: {
        const op = v.getUint16(3, true);
        this.ctl([0x38, ...p.slice(1, 7)]);
        if (op === RENDER_BEGIN || op === RENDER_END) this.endRender();
        if (op === RENDER_PATTERN) this.render(pad16());
        return;
      }
      case 0xfb: case 0xfc: return;
      default: return;
    }
  }

  private pendingBlock: { pad: number; head: Uint8Array } | null = null;

  private sendSettings(proj: number) {
    // As a real one: only for the project it's in.
    if (proj !== this.status.project) return this.ctl([0x7d, proj, 0x00]);
    const l = this.state();
    this.ctl(encodeSettingsReply(decodeSettings(proj + 1, l.words, l.name), l.words));
  }

  /** Simulate someone turning the tempo: the project's, or a bank's (0-based) and the unit set to follow it. */
  turnTempo(bpm: number, bank?: number) {
    this.setGlobal(ID_TEMPO_SELECT, bank === undefined ? 1 : 0);
    this.setGlobal(bank === undefined ? ID_TEMPO : ID_BANK_TEMPO + bank, Math.round(bpm * 100));
  }

  /** Simulate someone putting a sound on a pad, as loading a DOOM OS kit does. PADCONF.BIN doesn't have it until the unit saves. */
  loadByHand(pad: number, name: string, frames = 4800) {
    const smp = new Uint8Array(512 + frames * 4);
    smp.set(buildSmpHeader(frames, 2));
    this.putFile(this.smpKey(this.status.project, pad), smp);
    this.state().pads[pad] = newSampleBlock(pad, smp.length, name);
  }

  private setGlobal(id: number, value: number) {
    const w = this.state().words;
    if (id === ID_BANK) this.status = { ...this.status, bank: value, pad: 0 };
    else if (id === ID_PAD) this.status = { ...this.status, pad: value };
    else if (id === ID_TEMPO) w[0] = ((w[0]! & ~0xffff) | (value & 0xffff)) >>> 0;
    else if (id === ID_TEMPO_SELECT) w[0] = value ? (w[0]! | 0x10000) >>> 0 : (w[0]! & ~0x10000) >>> 0;
    else if (id >= ID_BANK_PROTECT && id < ID_BANK_PROTECT + 10) { const k = 12 + id - ID_BANK_PROTECT; w[k] = ((w[k]! & ~1) | (value ? 1 : 0)) >>> 0; }
    else if (id >= ID_BANK_TEMPO && id < ID_BANK_TEMPO + 10) { const k = 12 + id - ID_BANK_TEMPO; w[k] = ((w[k]! & 1) | ((value & 0xffff) << 1)) >>> 0; }
    else if (id >= ID_BANK_VOLUME && id < ID_BANK_VOLUME + 10) {
      const bank = id - ID_BANK_VOLUME, i = 23 + (bank >> 1);
      w[i] = bank & 1 ? ((w[i]! & 0xffff) | ((value & 0xffff) << 16)) >>> 0 : ((w[i]! & 0xffff0000) | (value & 0xffff)) >>> 0;
    }
  }

  /** Truncate / normalize / emphasis on the simulated sample. */
  private editSample(pad: number, op: "truncate" | "normalize" | "emphasis", reply: number) {
    const key = this.smpKey(this.status.project, pad);
    const smp = this.files.get(key);
    const b = this.padBlock(pad);
    if (!smp || word(b, 0) === 0) {
      this.ctl([reply, 0x00]);
      return this.ctl([0x32, ...new Uint8Array(new Int32Array([-119]).buffer)]);
    }
    const ch = this.channelsOf(pad);
    let next = smp.slice();
    if (op === "truncate") {
      const s = word(b, 1) >>> 0, e = word(b, 2) >>> 0;
      next = new Uint8Array(512 + (e - s));
      next.set(smp.slice(0, 512));
      next.set(smp.slice(s, e), 512);
      new DataView(next.buffer).setUint32(4, next.length - 8, false);
      setWord(b, 0, next.length); setWord(b, 1, 512); setWord(b, 2, next.length); setWord(b, 11, 512);
    } else {
      const dv = new DataView(next.buffer);
      let peak = 1;
      for (let o = 512; o + 1 < next.length; o += 2) peak = Math.max(peak, Math.abs(dv.getInt16(o, false)));
      const gain = op === "normalize" ? 32767 / peak : 0.9;
      for (let o = 512; o + 1 < next.length; o += 2) dv.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(dv.getInt16(o, false) * gain))), false);
    }
    void ch;
    this.putFile(key, next);
    this.ctl([reply, 0x00]);
    this.tellLoaded();
  }

  /** Pad name as the unit reports it (tests). */
  padName(pad: number) {
    return blockName(this.padBlock(pad));
  }
}

export const DEMO_PAD_NAMES: Record<string, string> = {
  A1: "KICK DUSTY", A2: "SNARE CRACK", A3: "HAT CLOSED", A4: "HAT OPEN", A5: "RIM", A6: "CLAP", A7: "SHAKER", A8: "PERC CONGA",
  A9: "VOX CHOP 1", A10: "VOX CHOP 2", A13: "KEYS Cm7", A14: "KEYS Fm9", A15: "BASS C", A16: "BASS G",
};

function seedDemo(dev: FakeSp404, doomos: boolean) {
  const proj = "dev:ROLAND/SP-404MKII/PROJECT_01";
  const names = new Array<string>(160).fill("");
  for (const [label, name] of Object.entries(DEMO_PAD_NAMES)) names[(label.charCodeAt(0) - 65) * 16 + Number(label.slice(1)) - 1] = name;
  const pads = [0, 1, 2].map((k) => newSampleBlock(k, 512 + 4800 * (k + 1) * 4, names[k]!, { bpm: 88 }));
  dev.putFile(`${proj}/PADCONF.BIN`, buildPadconf({ name: "DEMO BEAT", tempo: 88, padNames: names, pads }));
  const q = 120;
  const beat = buildPattern([
    ...[0, 10].map((s) => ({ tick: s * q, pad: 0 })),
    ...[4, 12].map((s) => ({ tick: s * q, pad: 1 })),
    ...Array.from({ length: 8 }, (_, i) => ({ tick: i * 2 * q, pad: 2, velocity: i % 2 ? 80 : 110 })),
  ], 1);
  dev.putFile(`${proj}/PTN/PTN00001.BIN`, serializePattern(beat));
  dev.putFile(`${proj}/PTN/PTN00002.BIN`, serializePattern(buildPattern([{ tick: 0, pad: 12, gate: 1920 }, { tick: 1920, pad: 13, gate: 1920 }], 2)));
  dev.putFile(`${proj}/PTN/PATTERNCHAIN_00.CHN`, new TextEncoder().encode(buildChain({ repeat: "All", current: 0, patterns: [0, 0, 1] })));
  for (const [i, label] of ["1-01", "1-02", "1-03"].entries()) {
    const frames = 4800 * (i + 1);
    const smp = new Uint8Array(512 + frames * 4);
    smp.set(buildSmpHeader(frames, 2));
    const dv = new DataView(smp.buffer);
    for (let f = 0; f < frames; f++) {
      const x = Math.round(Math.sin((f / 48000) * 2 * Math.PI * (110 * (i + 1))) * 12000 * Math.exp(-f / 9000));
      dv.setInt16(512 + f * 4, x, false);
      dv.setInt16(514 + f * 4, x, false);
    }
    dev.putFile(`${proj}/SMPL/BANK${label}.SMP`, smp);
  }
  dev.dirs.add(`${proj}/PICTURE`);
  if (doomos) dev.putFile(`${proj}/FAKE_DOOMOS_DATA.DAT`, new Uint8Array(64));
  dev.dirs.add("dev:ROLAND/SP-404MKII/PROJECT_02");
  dev.dirs.add("sd:IMPORT");
  dev.dirs.add("sd:EXPORT");
}
