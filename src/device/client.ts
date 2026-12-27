/**
 * Host-side client for the SP-404MKII USB serial link: file API on channel 6, status and
 * project control on channel 5. One file request is in flight at a time; a status poll
 * runs throughout, both to follow the unit and to keep the host session (and its file
 * handles) alive.
 */
import { CH_CONTROL, CH_FILE, Deframer, encodeMessage, longMessage, shortMessage, type Message } from "../protocol/frame";
import { parseDeviceError, parseStatus, selectProject, STATUS_POLL, type DeviceStatus } from "../protocol/control";
import { CHUNK, OpenFlags, parseDirEntry, parseReply, parseStat, req, WRITE_BATCH, type DirEntry, type Reply, type Stat } from "../protocol/fileapi";
import { assertWritable, type WritePolicy } from "./safety";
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
  policy: WritePolicy;
  pollMs?: number;
  timeoutMs?: number;
  /** Wait this long after the last message before closing the port (closing mid-session can freeze the unit). */
  closeDelayMs?: number;
}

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
  last: DeviceStatus | undefined;
  readonly policy: WritePolicy;
  private opts: Required<Omit<ClientOptions, "policy">>;

  constructor(private transport: Transport, opts: ClientOptions) {
    this.policy = opts.policy;
    this.opts = { pollMs: opts.pollMs ?? 500, timeoutMs: opts.timeoutMs ?? 4000, closeDelayMs: opts.closeDelayMs ?? 3000 };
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
      if (err !== undefined) for (const l of this.errorListeners) l(err);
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

  /** Guarded write. See safety.ts: firmware paths are never written; everything else is opt-in and allowlisted. */
  async writeFile(path: string, data: Uint8Array): Promise<void> {
    assertWritable(path, data.length, this.policy);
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
   * Write a pattern so the unit hears it: the unit keeps the current project's patterns in
   * memory, so switch away, write, and switch back (SparkyMK2 docs/re/04-patterns.md).
   * Playback stops during the switch.
   */
  async writePatternLive(project1: number, path: string, data: Uint8Array): Promise<void> {
    assertWritable(path, data.length, this.policy);
    const s = await this.status();
    const current = s.project + 1;
    if (current !== project1) {
      await this.writeFile(path, data);
      return;
    }
    const away = project1 === 16 ? 15 : project1 + 1;
    await this.selectProject(away);
    try {
      await this.writeFile(path, data);
    } finally {
      await this.selectProject(project1);
    }
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
