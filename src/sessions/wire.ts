/**
 * Records what goes over the cables for a call. What nobody asked for is left out: the status poll and the look at the
 * pads go on all the time (view.ts), and what they find is in the events.
 */
import { createHash } from "node:crypto";
import type { Transport } from "../device/transport";
import { CARD_PREFIX, CMD_REQUEST, DEVICE_ROOT, Op, OpenFlags, parseDirEntry, parseReply, parseRequest, parseStat } from "../protocol/fileapi";
import { CH_CONTROL, CH_FILE, Deframer, type Message } from "../protocol/frame";
import { DEVICE_ERRORS, GLOBAL_TARGET, parseDeviceError, parseStatus, RENDER_BEGIN, RENDER_END, renderResult, STATUS_POLL } from "../protocol/control";
import { BANKS, padLabel, slotFromPatternFileName } from "../formats/pads";
import { fileKey, parseKey } from "../history/keys";
import type { MidiPort } from "../midi/io";
import { noteToPad, type MidiMapOptions } from "../midi/map";
import { MidiParser, type MidiEvent } from "../midi/parse";
import { currentCall, type Recorder, type Wire } from "./recorder";

/** Longer messages are parts of samples and big files. The history has the ones that were changed, whole. */
const WHOLE = 2048, START = 64;

const wire = (port: Wire["port"], what: string, payload: Uint8Array): Wire => ({
  port, what, bytes: payload.length,
  hex: Buffer.from(payload.length > WHOLE ? payload.subarray(0, START) : payload).toString("hex"),
  ...(payload.length > WHOLE ? { sha256: createHash("sha256").update(payload).digest("hex") } : {}),
});

/** The unit asks for things too, while it writes what it rendered to a file here (client.ts). */
const isRequest = (m: Message) => m.channel === CH_FILE && m.payload[3] === CMD_REQUEST;

/** The same link, with what's said on it for a call written down. */
export function recordSerial(t: Transport, recorder: Recorder): Transport {
  const out = new Deframer(), back = new Deframer();
  /** Requests take turns, so an answer is for whoever asked last. Except the status: that's asked for in between. */
  let asker: string | null = null, statusFor: string | null = null, op: number | null = null;
  const heard = (m: Message) => {
    // Acknowledgements of the messages themselves.
    if (m.short && m.channel === CH_FILE) return;
    const status = m.channel === CH_CONTROL && !!parseStatus(m.payload), call = status ? statusFor : asker;
    if (status) statusFor = null;
    if (call && recorder.busy(call)) recorder.wire("got", call, false, () => wire("serial", answered(m, op), m.payload));
  };
  return {
    write(bytes) {
      const call = currentCall();
      out.push(bytes);
      for (const m of out.drain()) {
        // An answer to the unit. Whoever asked it last still waits for its own.
        if (m.channel === CH_FILE && !isRequest(m)) continue;
        if (m.channel === CH_CONTROL && m.payload[0] === STATUS_POLL[0]) statusFor = call ?? statusFor;
        else { asker = call; op = m.channel === CH_FILE ? m.payload[4]! : null; }
        if (call) { const { what, writes } = asked(m); recorder.wire("sent", call, writes, () => wire("serial", what, m.payload)); }
      }
      t.write(bytes);
    },
    onData: (cb) => t.onData((bytes) => {
      back.push(bytes);
      for (const m of back.drain()) heard(m);
      cb(bytes);
    }),
    onLost: t.onLost && ((cb) => t.onLost!(cb)),
    close: () => t.close(),
  };
}

/** The same port, with what's played on it for a call written down. What comes in is in the events. */
export function recordMidi(port: MidiPort, recorder: Recorder, map: MidiMapOptions): MidiPort {
  return {
    name: port.name,
    onMessage: (cb) => port.onMessage(cb),
    onLost: port.onLost && ((cb) => port.onLost!(cb)),
    close: () => port.close(),
    send(bytes) {
      const call = currentCall();
      if (call) recorder.wire("sent", call, true, () => wire("midi", new MidiParser().push(bytes).map((e) => played(e, map)).join(", "), bytes));
      port.send(bytes);
    },
  };
}

const u16 = (p: Uint8Array, at: number) => (p[at] ?? 0) | ((p[at + 1] ?? 0) << 8);
const text = (p: Uint8Array) => new TextDecoder().decode(p).replace(/\0+$/, "");
const pad = (n: number) => (n < 160 ? `pad ${padLabel(n)}` : n === GLOBAL_TARGET ? "the project" : `pad ${n}`);
const hex = (n: number) => `0x${n.toString(16).padStart(2, "0")}`;

/** A path as the tools write it, and which pattern or pad it's for: a file's name counts slots from 1, so B1 is PTN00017. */
function place(remote: string): string {
  const path = remote.startsWith(DEVICE_ROOT) ? remote.slice(DEVICE_ROOT.length).replace(/^\/+/, "") : CARD_PREFIX + remote.replace(/^\/+/, "");
  const slot = slotFromPatternFileName(path.split("/").at(-1)!);
  if (slot !== undefined) return `${path} (pattern ${padLabel(slot)})`;
  let sample: number | null = null;
  try { const k = parseKey(fileKey(path)); if (k.kind === "file") sample = k.smpPad; } catch {}
  return sample === null || sample > 159 ? path : `${path} (sample of ${pad(sample)})`;
}

/** What a message to the unit asks for, and whether that changes something. Never throws: an odd message is still worth recording. */
export function asked(m: Message): { what: string; writes: boolean } {
  try { return m.channel === CH_FILE ? askedFile(m.payload) : askedControl(m.payload); } catch { return { what: "?", writes: true }; }
}

function askedFile(p: Uint8Array): { what: string; writes: boolean } {
  const r = parseRequest(p), reads = (what: string) => ({ what, writes: false }), writes = (what: string) => ({ what, writes: true });
  const path = () => place(text(r.tail));
  switch (r.op) {
    case Op.Open: return r.first === OpenFlags.ReadOnly ? reads(`open ${path()} to read`) : writes(`open ${path()} to write`);
    case Op.Write: return writes(`write ${r.tail.length} bytes`);
    case Op.Unlink: return writes(`delete ${path()}`);
    case Op.Mkdir: return writes(`make folder ${path()}`);
    case Op.Close: return reads("close");
    case Op.Read: return reads("read");
    case Op.OpenDir: return reads(`open folder ${path()}`);
    case Op.ReadDir: return reads("next in folder");
    case Op.CloseDir: return reads("close folder");
    case Op.Stat: return reads(`look for ${path()}`);
    default: return writes(`file request ${hex(r.op)}`);
  }
}

function askedControl(p: Uint8Array): { what: string; writes: boolean } {
  const reads = (what: string) => ({ what, writes: false }), writes = (what: string) => ({ what, writes: true });
  const at = u16(p, 1);
  switch (p[0]) {
    case 0xfe: return reads("which project, bank and pad?");
    case 0xfd: return reads(`settings of project ${p[1]! + 1}?`);
    case 0x9e: return reads(`settings of ${pad(at)}?`);
    case 0x9a: return writes(`go to project ${p[1]! + 1}`);
    case 0x01: return writes(`set ${hex(p[1]!)} of ${pad(u16(p, 3))} to ${new DataView(p.buffer, p.byteOffset).getInt32(5, true)}`);
    case 0x02: return writes(`name ${pad(at)} "${text(p.subarray(3))}"`);
    case 0x35: return writes(`name the project "${text(p.subarray(2))}"`);
    case 0x91: return writes(`${p[3] ? "get ready to load" : "delete"} ${pad(at)}`);
    case 0x9d: return writes("get ready for a sample");
    case 0x1e: return writes(`settings for ${pad(at)}`);
    case 0x9f: return writes(`finish loading ${pad(at)}`);
    case 0x98: return writes(`truncate ${pad(at)}`);
    case 0xa3: return writes(`normalize ${pad(at)}`);
    case 0xa9: return writes(`emphasis on ${pad(at)}`);
    case 0x95: return writes(`${u16(p, 5) ? "swap" : "move"} ${pad(at)} ${u16(p, 5) ? "with" : "to"} ${pad(u16(p, 3))}`);
    case 0x8e: return writes(`play ${pad(at)}`);
    case 0x8f: return writes(`stop ${pad(at)}`);
    case 0xb8: { const op = u16(p, 3); return reads(op === RENDER_BEGIN ? "get ready to render" : op === RENDER_END ? "stop rendering" : `render pattern ${padLabel(at)}`); }
    case 0xfb: return writes("begin");
    case 0xfc: return writes("end");
    default: return writes(`control ${hex(p[0] ?? 0)}`);
  }
}

/** What the unit said. `op` is the file request it answers. */
export function answered(m: Message, op: number | null): string {
  try { return isRequest(m) ? askedHere(m.payload) : m.channel === CH_FILE ? answeredFile(m.payload, op) : answeredControl(m.payload); } catch { return "?"; }
}

function askedHere(p: Uint8Array): string {
  const r = parseRequest(p);
  return r.op === Op.Write ? `here are ${r.second} bytes` : r.op === Op.Seek ? `go to byte ${r.second}` : `file request ${hex(r.op)}`;
}

function answeredFile(p: Uint8Array, op: number | null): string {
  const r = parseReply(p);
  if (r.type === "ack") return "ok";
  if (r.type === "status") return r.result !== -1 ? (op === Op.Write ? `${r.result} bytes written` : "ok") : op === Op.Stat ? "not there" : op === Op.ReadDir ? "no more" : `refused (${r.extra})`;
  if (op === Op.Stat) { const s = parseStat(r.data); return s.isDir ? "a folder" : `there, ${s.size} bytes`; }
  if (op === Op.ReadDir) { const e = parseDirEntry(r.data); return `${e.name}${e.isDir ? "/" : ""}`; }
  return `${r.data.length} bytes${r.last ? "" : ", more to come"}`;
}

function answeredControl(p: Uint8Array): string {
  const s = parseStatus(p), error = parseDeviceError(p), rendered = renderResult(p);
  if (s) return `project ${s.project + 1}, bank ${BANKS[s.bank] ?? s.bank}, pad ${s.pad + 1}${s.workingMode ? ", on a menu screen" : ""}`;
  if (error !== undefined) return `error ${error}${DEVICE_ERRORS[error] ? ` (${DEVICE_ERRORS[error]})` : ""}`;
  if (rendered !== undefined) return rendered ? `couldn't render pattern ${padLabel(u16(p, 1))} (${rendered})` : `rendered pattern ${padLabel(u16(p, 1))}`;
  switch (p[0]) {
    case 0x7d: return `settings of project ${p[1]! + 1}`;
    case 0x1e: return `settings of ${pad(u16(p, 1))}`;
    case 0x1a: return p.length >= 5 ? `loaded project ${p[1]! + 1}` : "switching project";
    default: return `ok (${hex(p[0] ?? 0)})`;
  }
}

function played(e: MidiEvent, map: MidiMapOptions): string {
  if (e.type === "noteon" || e.type === "noteoff") {
    const p = noteToPad(e.channel, e.note, map), on = e.type === "noteon";
    return `${on ? "hit" : "let go of"} ${p?.kind === "pad" ? pad(p.pad) : p?.kind === "ext-source" ? "EXT SOURCE" : `note ${e.note} on channel ${e.channel}`}${on ? ` at ${e.velocity}` : ""}`;
  }
  if (e.type === "cc") return `CC ${e.controller} on channel ${e.channel}: ${e.value}`;
  if (e.type === "pc") return `program ${e.program} on channel ${e.channel}`;
  return e.type;
}
