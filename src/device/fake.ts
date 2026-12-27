/**
 * An in-memory SP-404MKII for tests and `--fake` demo mode. It speaks the same serial
 * framing and file API as the unit (as documented by SparkyMK2's RE notes), keeps a small
 * filesystem for both volumes, reports status, and emits pad hits over a fake MIDI port.
 * It is a model of the protocol, not of Roland's firmware: behaviour on real hardware wins.
 */
import { encodeStatus, type DeviceStatus } from "../protocol/control";
import { ADDR_DEVICE, CH_CONTROL, CH_FILE, Deframer, encodeMessage, longMessage, shortMessage, type Message } from "../protocol/frame";
import { CHUNK, dataReply, DEVICE_ROOT, encodeDirEntry, encodeStat, Op, parseRequest, statusReply } from "../protocol/fileapi";
import { FLAG_LAST } from "../protocol/septet";
import { buildChain } from "../formats/chain";
import { noteToPad, padToNote, type MidiMapOptions } from "../midi/map";
import { MidiParser, noteOff, noteOn } from "../midi/parse";
import { buildPadconf } from "../formats/padconf";
import { buildPattern, serializePattern } from "../formats/pattern";
import { buildSmpHeader } from "../formats/smp";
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
}

export class FakeSp404 {
  /** key: "dev:<path>" or "sd:<path>" */
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>(["dev:", "sd:"]);
  status: DeviceStatus = { project: 0, bank: 0, pad: 0, position: null, workingMode: 0 };
  writesSeen: string[] = [];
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
  private player: ReturnType<typeof setTimeout> | null = null;

  constructor(private opts: FakeOptions = {}) {
    if (opts.seed !== false) seedDemo(this, !!opts.doomos);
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
    this.connected = true;
    return {
      write: (b) => { this.deframer.push(b); for (const m of this.deframer.drain()) this.handle(m); },
      onData: (cb) => { this.listeners.push(cb); },
      close: async () => { this.connected = false; this.listeners = []; },
    };
  }

  /** A fake USB MIDI port for the unit (input = what the unit sends). */
  midiPort(): MidiPort {
    return {
      name: "SP-404MKII (fake)",
      onMessage: (cb) => { this.midiListeners.push(cb); },
      send: (b) => {
        this.midiReceived.push(b);
        // The unit sounds pads it receives notes for; it does not echo them back as PAD Note Out.
        for (const ev of this.midiIn.push(b)) {
          if (ev.type !== "noteon") continue;
          const p = noteToPad(ev.channel, ev.note, this.opts.midiMap);
          if (p?.kind === "pad") { this.sound(p.pad); this.padsPlayedByHost.push(p.pad); }
        }
      },
      close: async () => { this.midiListeners = []; },
    };
  }

  private sound(pad: number) {
    this.status = { ...this.status, bank: Math.floor(pad / 16), pad: pad % 16 };
    this.hitAt = Date.now();
  }

  /** Simulate someone hitting a pad on the unit. */
  hit(pad: number, velocity = 100) {
    this.sound(pad);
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
    const t0 = Date.now() + 50;
    let bar = 0;
    const playBar = () => {
      const barStart = t0 + bar * 16 * p16;
      for (const [step, pad, skew] of groove) {
        const at = barStart + step * p16 + skew + (Math.random() - 0.5) * 8;
        setTimeout(() => { if (this.player) this.hit(pad, 100); }, Math.max(0, at - Date.now()));
      }
      bar++;
      this.player = setTimeout(playBar, Math.max(0, t0 + bar * 16 * p16 - Date.now()));
    };
    this.player = setTimeout(playBar, 0);
  }

  stopPlayer() {
    if (this.player) clearTimeout(this.player);
    this.player = null;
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
    if (m.channel === CH_CONTROL) {
      const p = m.payload;
      if (p[0] === 0xfe) this.out(longMessage(CH_CONTROL, encodeStatus(this.currentStatus()), ADDR_DEVICE));
      else if (p[0] === 0x9a) {
        this.status = { ...this.status, project: p[1]! };
        this.out(shortMessage(CH_CONTROL, [0x1a, 0x00], ADDR_DEVICE));
      }
      return;
    }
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
        return this.reply(statusReply(this.files.delete(k) ? 0 : -1, 2));
      }
      default:
        return this.reply(statusReply(-1, 22));
    }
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
  dev.putFile(`${proj}/PADCONF.BIN`, buildPadconf({ name: "DEMO BEAT", tempo: 88, padNames: names }));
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
    dev.putFile(`${proj}/SMPL/BANK${label}.SMP`, smp);
  }
  dev.dirs.add(`${proj}/PICTURE`);
  if (doomos) dev.putFile(`${proj}/FAKE_DOOMOS_DATA.DAT`, new Uint8Array(64));
  dev.dirs.add("dev:ROLAND/SP-404MKII/PROJECT_02");
  dev.dirs.add("sd:IMPORT");
  dev.dirs.add("sd:EXPORT");
}
