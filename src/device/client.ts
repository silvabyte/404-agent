/**
 * Host-side client for the SP-404MKII USB serial link: file API on channel 6, status and
 * project control on channel 5. One file request is in flight at a time; a status poll
 * runs throughout, both to follow the unit and to keep the host session (and its file
 * handles) alive.
 */
import { CH_CONTROL, CH_FILE, Deframer, encodeMessage, longMessage, shortMessage, type Message } from "../protocol/frame";
import {
  BEFORE_SAMPLE_WRITE, BRACKET_END, bracketBegin, commitPad, deletePad, DEVICE_ERRORS, emphasisPad, GLOBAL_TARGET, movePad, normalizePad,
  parseDeviceError, parseStatus, prepareImport, previewStart, previewStop, projectSettings, readPadBlock, selectProject, setPadName,
  setParam, setProjectName, STATUS_POLL, truncatePad, type DeviceStatus,
} from "../protocol/control";
import { CHUNK, OpenFlags, parseDirEntry, parseReply, parseStat, req, WRITE_BATCH, type DirEntry, type Reply, type Stat } from "../protocol/fileapi";
import { encodeBlock, IMPORT_BLOCK_LEN, parseBlock, type PadBlock, type SetParam } from "../formats/padblock";
import { parseSettingsReply, type ProjectSettings } from "../formats/project";
import { assertWritable } from "./safety";
import type { Transport } from "./transport";


export interface PadHit {
  /** ms since epoch */
  t: number;
  pad: number;
  velocity: number | null;
  source: "midi" | "serial" | "replay" | "fake";
}

export class DeviceError extends Error {}

type Listener<T> = (v: T) => void;

/**
 * A pad hit seen in two consecutive status polls: the sounding position restarted, or a
 * different pad started sounding. Serial status cannot see velocity, and hits closer
 * together than the poll interval merge, so MIDI is preferred when PAD Note Out is on.
 */
export function detectHit(prev: DeviceStatus | undefined, cur: DeviceStatus): number | undefined {
  if (cur.position === null) return undefined;
  const pad = cur.bank * 16 + cur.pad;
  if (!prev || prev.position === null) return pad;
  const prevPad = prev.bank * 16 + prev.pad;
  if (pad !== prevPad) return pad;
  if (cur.position < prev.position) return pad;
  return undefined;
}

export interface ClientOptions {
  pollMs?: number;
  timeoutMs?: number;
  /** Wait this long after the last message before closing the port (closing mid-session can freeze the unit). */
  closeDelayMs?: number;
  /** After an edit, wait this long for an unsolicited device error (failed edits are still acknowledged). */
  settleMs?: number;
}

type ControlWaiter = { match: (p: Uint8Array) => boolean; resolve: (p: Uint8Array) => void };

export class Sp404Client {
  private deframer = new Deframer();
  private pending: ((r: Reply) => boolean) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private poll: ReturnType<typeof setInterval> | null = null;
  private lastSend = 0;
  private statusListeners: Listener<DeviceStatus>[] = [];
  private hitListeners: Listener<PadHit>[] = [];
  private errorListeners: Listener<number>[] = [];
  private statusWaiters: Listener<DeviceStatus>[] = [];
  private controlWaiters: ControlWaiter[] = [];
  private errors: Array<{ t: number; code: number }> = [];
  last: DeviceStatus | undefined;
  private opts: Required<ClientOptions>;

  constructor(private transport: Transport, opts: ClientOptions = {}) {
    this.opts = { pollMs: opts.pollMs ?? 500, timeoutMs: opts.timeoutMs ?? 4000, closeDelayMs: opts.closeDelayMs ?? 3000, settleMs: opts.settleMs ?? 150 };
    transport.onData((b) => this.onBytes(b));
  }

  onStatus(cb: Listener<DeviceStatus>) { this.statusListeners.push(cb); }
  onHit(cb: Listener<PadHit>) { this.hitListeners.push(cb); }
  onDeviceError(cb: Listener<number>) { this.errorListeners.push(cb); }

  /** Start the status poll (keep-alive). */
  start(): void {
    if (this.poll) return;
    this.sendControl(STATUS_POLL);
    this.poll = setInterval(() => this.sendControl(STATUS_POLL), this.opts.pollMs);
  }

  setPollInterval(ms: number): void {
    this.opts.pollMs = ms;
    if (this.poll) { clearInterval(this.poll); this.poll = null; this.start(); }
  }

  async status(): Promise<DeviceStatus> {
    const p = new Promise<DeviceStatus>((resolve, reject) => {
      const timer = setTimeout(() => reject(new DeviceError("no status reply: is the unit on and connected?")), this.opts.timeoutMs);
      this.statusWaiters.push((s) => { clearTimeout(timer); resolve(s); });
    });
    this.sendControl(STATUS_POLL);
    return p;
  }

  async close(): Promise<void> {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    await this.chain.catch(() => {});
    const wait = this.lastSend + this.opts.closeDelayMs - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    await this.transport.close();
  }

  private send(m: Message) {
    this.lastSend = Date.now();
    this.transport.write(encodeMessage(m));
  }

  private sendControl(payload: number[]) {
    this.send(payload.length <= 7 ? shortMessage(CH_CONTROL, payload) : longMessage(CH_CONTROL, payload));
  }

  private onBytes(b: Uint8Array) {
    this.deframer.push(b);
    for (const m of this.deframer.drain()) this.dispatch(m);
  }

  private dispatch(m: Message) {
    if (m.channel === CH_FILE) {
      if (m.short) return; // 7C acks and unsolicited notices
      let r: Reply;
      try { r = parseReply(m.payload); } catch { return; }
      if (r.type === "ack") return;
      if (this.pending && this.pending(r)) this.pending = null;
      return;
    }
    if (m.channel === CH_CONTROL) {
      const w = this.controlWaiters.findIndex((x) => x.match(m.payload));
      if (w >= 0) {
        const [waiter] = this.controlWaiters.splice(w, 1);
        waiter!.resolve(m.payload);
        return;
      }
      const s = parseStatus(m.payload);
      if (s) {
        const hit = detectHit(this.last, s);
        this.last = s;
        for (const l of this.statusListeners) l(s);
        const waiters = this.statusWaiters.splice(0);
        for (const w of waiters) w(s);
        if (hit !== undefined) for (const l of this.hitListeners) l({ t: Date.now(), pad: hit, velocity: null, source: "serial" });
        return;
      }
      const err = parseDeviceError(m.payload);
      if (err !== undefined) {
        this.errors.push({ t: Date.now(), code: err });
        if (this.errors.length > 50) this.errors.shift();
        for (const l of this.errorListeners) l(err);
      }
    }
  }

  /** Serialise a file-channel exchange. `collect` returns true once the exchange is complete. */
  private exchange<T>(what: string, send: () => void, collect: (r: Reply) => T | undefined): Promise<T> {
    const run = () =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => { this.pending = null; reject(new DeviceError(`timed out waiting for ${what}`)); }, this.opts.timeoutMs);
        this.pending = (r) => {
          let out: T | undefined;
          try { out = collect(r); } catch (e) { clearTimeout(timer); reject(e); return true; }
          if (out === undefined) return false;
          clearTimeout(timer);
          resolve(out);
          return true;
        };
        send();
      });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  private call(what: string, payload: Uint8Array): Promise<Reply> {
    return this.exchange(what, () => this.send(longMessage(CH_FILE, payload)), (r) => r);
  }

  private async statusCall(what: string, payload: Uint8Array): Promise<number> {
    const r = await this.call(what, payload);
    if (r.type !== "status") throw new DeviceError(`unexpected data reply to ${what}`);
    if (r.result === -1) throw new DeviceError(`${what} refused (errno ${r.extra})`);
    return r.result;
  }

  async stat(path: string): Promise<Stat | null> {
    const r = await this.call(`stat ${path}`, req.stat(path));
    if (r.type === "data") return parseStat(r.data);
    if (r.type === "status" && r.result === -1) return null;
    throw new DeviceError(`unexpected reply to stat ${path}`);
  }

  async listDir(path: string): Promise<DirEntry[]> {
    const dir = await this.statusCall(`opendir ${path}`, req.opendir(path));
    const out: DirEntry[] = [];
    try {
      for (let i = 0; i < 4096; i++) {
        const r = await this.call("readdir", req.readdir(dir));
        if (r.type !== "data") break;
        const e = parseDirEntry(r.data);
        if (e.name !== "." && e.name !== "..") out.push(e);
      }
    } finally {
      // The card closes enumerated handles itself and refuses closedir; that is fine.
      await this.call("closedir", req.closedir(dir)).catch(() => {});
    }
    return out;
  }

  private read(handle: number, count: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    return this.exchange("read", () => this.send(longMessage(CH_FILE, req.read(handle, count))), (r) => {
      if (r.type === "status") {
        if (r.result === -1) throw new DeviceError("read refused");
        return concat(parts);
      }
      if (r.type === "data") {
        parts.push(r.data);
        return r.last ? concat(parts) : undefined;
      }
      return undefined;
    });
  }

  async readFile(path: string, maxBytes = 64 << 20): Promise<Uint8Array> {
    const st = await this.stat(path);
    if (!st) throw new DeviceError(`no such file: ${path}`);
    if (st.isDir) throw new DeviceError(`is a directory: ${path}`);
    if (st.size > maxBytes) throw new DeviceError(`${path} is ${st.size} bytes, over the ${maxBytes}-byte limit`);
    const h = await this.statusCall(`open ${path}`, req.open(path, OpenFlags.ReadOnly));
    try {
      const parts: Uint8Array[] = [];
      let got = 0;
      while (got < st.size) {
        const chunk = await this.read(h, Math.min(0x20000, st.size - got));
        if (chunk.length === 0) break;
        parts.push(chunk);
        got += chunk.length;
      }
      return concat(parts);
    } finally {
      await this.call("close", req.close(h)).catch(() => {});
    }
  }

  /** Read the first `count` bytes of a file (e.g. an SMP header). */
  async readHead(path: string, count: number): Promise<Uint8Array | null> {
    const st = await this.stat(path);
    if (!st || st.isDir) return null;
    const h = await this.statusCall(`open ${path}`, req.open(path, OpenFlags.ReadOnly));
    try {
      return await this.read(h, Math.min(count, st.size));
    } finally {
      await this.call("close", req.close(h)).catch(() => {});
    }
  }

  /** Write a whole file (create/truncate), then verify its size. Firmware paths are refused (safety.ts). */
  async writeFile(path: string, data: Uint8Array): Promise<void> {
    assertWritable(path);
    await this.ensureParent(path);
    const h = await this.statusCall(`open ${path} for writing`, req.open(path, OpenFlags.CreateTruncateReadWrite));
    try {
      let off = 0;
      while (off < data.length) {
        const batch: Uint8Array[] = [];
        while (batch.length < WRITE_BATCH && off < data.length) {
          batch.push(data.subarray(off, off + CHUNK));
          off += CHUNK;
        }
        const expected = batch.reduce((n, c) => n + c.length, 0);
        const written = await this.exchange("write", () => batch.forEach((c, i) => this.send(longMessage(CH_FILE, req.write(h, c, i === batch.length - 1)))), (r) =>
          r.type === "status" ? r.result : undefined,
        );
        if (written !== expected) throw new DeviceError(`write accepted ${written} of ${expected} bytes`);
      }
    } finally {
      await this.call("close", req.close(h)).catch(() => {});
    }
    const st = await this.stat(path);
    if (!st || st.size !== data.length) throw new DeviceError(`verify failed for ${path}: size ${st?.size} != ${data.length}`);
  }

  /** Delete a file. Missing files are fine. Firmware paths are refused. */
  async deleteFile(path: string): Promise<boolean> {
    assertWritable(path);
    const r = await this.call(`unlink ${path}`, req.unlink(path));
    return r.type === "status" && r.result !== -1;
  }

  async mkdir(path: string): Promise<void> {
    assertWritable(path);
    if (await this.stat(path)) return;
    await this.ensureParent(path);
    await this.call(`mkdir ${path}`, req.mkdir(path));
  }

  private async ensureParent(path: string): Promise<void> {
    const parent = path.replace(/\/[^/]*$/, "");
    if (!parent || parent === path || /^SD:$/.test(parent) || parent === "ROLAND") return;
    if (!(await this.stat(parent))) await this.mkdir(parent);
  }

  /** Select a project (1-16) and wait for the unit to report it. */
  async selectProject(project1: number): Promise<void> {
    this.sendControl(selectProject(project1 - 1));
    const deadline = Date.now() + this.opts.timeoutMs;
    while (Date.now() < deadline) {
      await Bun.sleep(150);
      const s = await this.status();
      if (s.project === project1 - 1) return;
    }
    throw new DeviceError(`unit did not switch to project ${project1}`);
  }

  /**
   * Run `fn` while `project1` is the current project, then go back to where the unit was.
   * Pad and project-settings commands only act on the current project.
   */
  async inProject<T>(project1: number, fn: () => Promise<T>): Promise<T> {
    const current = (await this.status()).project + 1;
    if (current === project1) return fn();
    await this.selectProject(project1);
    try {
      return await fn();
    } finally {
      await this.selectProject(current);
    }
  }

  /**
   * Run `fn` (file writes) so that the unit reloads `project1` afterwards: it keeps the current
   * project's patterns, settings and pictures in memory, so switch away, write, and switch back
   * (SparkyMK2 docs/re/04-patterns.md). Playback stops during the switch.
   */
  async withReload<T>(project1: number, fn: () => Promise<T>): Promise<T> {
    const current = (await this.status()).project + 1;
    if (current !== project1) return fn();
    const away = project1 === 16 ? 15 : project1 + 1;
    await this.selectProject(away);
    try {
      return await fn();
    } finally {
      await this.selectProject(project1);
    }
  }

  /** Write a pattern so the unit hears it (see withReload). */
  async writePatternLive(project1: number, path: string, data: Uint8Array): Promise<void> {
    assertWritable(path);
    await this.withReload(project1, () => this.writeFile(path, data));
  }

  // ---------------------------------------------------------------- channel 5 requests

  /** Send a control payload and wait for the reply `match` accepts. Serialised with file requests. */
  control(what: string, payload: number[], match: ((p: Uint8Array) => boolean) | null, timeoutMs = this.opts.timeoutMs): Promise<Uint8Array | null> {
    const run = () =>
      new Promise<Uint8Array | null>((resolve, reject) => {
        if (!match) { this.sendControl(payload); resolve(null); return; }
        const waiter: ControlWaiter = { match, resolve: (p) => { clearTimeout(timer); resolve(p); } };
        const timer = setTimeout(() => {
          this.controlWaiters = this.controlWaiters.filter((w) => w !== waiter);
          reject(new DeviceError(`timed out waiting for the unit to answer ${what}`));
        }, timeoutMs);
        this.controlWaiters.push(waiter);
        this.sendControl(payload);
      });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Run an edit and fail if the unit pushes an error for it (it acknowledges failed edits with 0). */
  private async edit<T>(what: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    const out = await fn();
    if (this.opts.settleMs) await Bun.sleep(this.opts.settleMs);
    const err = this.errors.find((e) => e.t >= t0);
    if (err) throw new DeviceError(`the unit reported an error for ${what}: ${DEVICE_ERRORS[err.code] ?? "code"} (${err.code})`);
    return out;
  }

  private replyTo = (cmd: number) => (p: Uint8Array) => p[0] === cmd;

  async readPad(pad: number): Promise<PadBlock> {
    const p = await this.control(`pad block ${pad}`, readPadBlock(pad), (r) => r[0] === 0x1e && r.length >= 3 && (r[1]! | (r[2]! << 8)) === pad);
    return parseBlock(p!);
  }

  /** Set parameters on a pad (0-159) or, with target FFFF, project-wide. Each is echoed back. */
  async setParams(target: number, params: SetParam[]): Promise<void> {
    await this.edit(`set parameters on ${target === GLOBAL_TARGET ? "the project" : `pad ${target}`}`, async () => {
      for (const { id, value } of params) {
        await this.control(`set parameter 0x${id.toString(16)}`, setParam(id, target, value), (r) => r[0] === 0x01 && r[1] === (id & 0xff) && (r[3]! | (r[4]! << 8)) === target);
      }
    });
  }

  async setPadName(pad: number, name: string): Promise<void> {
    await this.control(`pad name ${pad}`, setPadName(pad, name), (r) => r[0] === 0x02 && (r[1]! | (r[2]! << 8)) === pad);
  }

  /** Renames the current project (the unit ignores the project number). */
  async setProjectName(project1: number, name: string): Promise<void> {
    await this.control("project name", setProjectName(project1 - 1, name), this.replyTo(0x35));
  }

  async projectSettings(project1: number): Promise<ProjectSettings> {
    const p = await this.control(`project ${project1} settings`, projectSettings(project1 - 1), (r) => r[0] === 0x7d && r[1] === project1 - 1);
    return parseSettingsReply(p!);
  }

  async deletePadSample(pad: number): Promise<void> {
    await this.edit(`delete pad ${pad}`, () => this.control(`delete pad ${pad}`, deletePad(pad), this.replyTo(0x11)));
  }

  /** Truncate / normalize / emphasis: destructive edits the unit does to the sample itself. */
  async padOperation(op: "truncate" | "normalize" | "emphasis", pad: number): Promise<void> {
    const [payload, reply] = op === "truncate" ? [truncatePad(pad), 0x18] : op === "normalize" ? [normalizePad(pad), 0x23] : [emphasisPad(pad), 0x29];
    await this.edit(`${op} pad ${pad}`, async () => {
      if (op !== "truncate") await this.control("begin", bracketBegin(0), null);
      try {
        await this.control(`${op} pad ${pad}`, payload, this.replyTo(reply), 30000);
      } finally {
        if (op !== "truncate") await this.control("end", BRACKET_END, null);
      }
    });
  }

  /** Drag a pad onto another: overwrite (the source becomes empty) or exchange. */
  async movePad(src: number, dst: number, mode: "overwrite" | "exchange"): Promise<void> {
    await this.edit(`move pad ${src} to ${dst}`, () => this.control("move pad", movePad(src, dst, mode === "exchange" ? 1 : 0), this.replyTo(0x15)));
  }

  /** Audition a pad over the serial link (no MIDI needed). */
  async preview(pad: number, ms: number): Promise<void> {
    await this.control(`preview pad ${pad}`, previewStart(pad), (r) => r[0] === 0x0e);
    await Bun.sleep(ms);
    await this.control(`stop preview ${pad}`, previewStop(pad), (r) => r[0] === 0x0f);
  }

  /**
   * Put a sample on a pad of the current project, the way the official app imports
   * (03-parameters.md / 02-files.md): prepare the pad, write the SMP, send the pad block,
   * commit. Returns the block the unit reports afterwards.
   */
  async loadSample(pad: number, smpPath: string, smp: Uint8Array, block: PadBlock): Promise<PadBlock> {
    assertWritable(smpPath);
    return this.edit(`load a sample onto pad ${pad}`, async () => {
      await this.control("begin import", bracketBegin(0xa0), null);
      try {
        await this.control("prepare pad", prepareImport(pad), this.replyTo(0x11));
        await this.control("prepare sample write", BEFORE_SAMPLE_WRITE, this.replyTo(0x1d));
        await this.deleteFile(smpPath.replace(/\.SMP$/i, ".TMP")).catch(() => false);
        await this.deleteFile(smpPath).catch(() => false);
        await this.writeFile(smpPath, smp);
        await this.control("pad block", [...encodeBlock(block, IMPORT_BLOCK_LEN)], null);
        await this.control("commit pad", commitPad(pad), (r) => r[0] === 0x1f && (r[1]! | (r[2]! << 8)) === pad);
      } finally {
        await this.control("end import", BRACKET_END, null);
      }
      return this.readPad(pad);
    });
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
