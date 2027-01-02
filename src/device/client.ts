/**
 * Host-side client for the SP-404MKII USB serial link: file API on channel 6, status and
 * project control on channel 5. One file request is in flight at a time; a status poll
 * runs throughout, both to follow the unit and to keep the host session (and its file
 * handles) alive.
 */
import { Clock, Deferred, Effect, FiberHandle, Schedule, Scope, Semaphore } from "effect";
import { attempt, DeviceError, messageOf, type Problem, type WriteRefused } from "../errors";
import { CH_CONTROL, CH_FILE, Deframer, encodeMessage, longMessage, shortMessage, type Message } from "../protocol/frame";
import {
  BEFORE_SAMPLE_WRITE, BRACKET_END, bracketBegin, commitPad, deletePad, DEVICE_ERRORS, emphasisPad, GLOBAL_TARGET, ID_BANK, ID_PAD, movePad, normalizePad,
  isRenderReply, parseDeviceError, parseStatus, prepareImport, previewStart, previewStop, projectSettings, readPadBlock, render, RENDER_BEGIN, RENDER_END, RENDER_PATTERN, renderResult, selectProject, setPadName,
  setParam, setProjectName, STATUS_POLL, truncatePad, type DeviceStatus,
} from "../protocol/control";
import { CHUNK, HOST_ACK, hostReply, Op, OpenFlags, parseDirEntry, parseReply, parseRequest, parseStat, req, WRITE_BATCH, type DirEntry, type Reply, type Stat } from "../protocol/fileapi";
import { encodeBlock, IMPORT_BLOCK_LEN, isEmpty, parseBlock, sampleBytes, type PadBlock, type SetParam } from "../formats/padblock";
import { savedSettings } from "../formats/padconf";
import { projectDir } from "../formats/pads";
import { isBareSettingsReply, newProject, parseSettingsReply, type ProjectSettings } from "../formats/project";
import { assertWritable } from "./safety";
import type { Transport } from "./transport";

export interface PadHit {
  /** ms since epoch */
  t: number;
  pad: number;
  velocity: number | null;
  source: "midi" | "serial" | "replay" | "fake";
}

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
  /** How long to wait for a project's samples after the unit has switched to it, if it doesn't say when it's done. */
  loadMs?: number;
  /** After an edit, wait this long for an unsolicited device error (failed edits are still acknowledged). */
  settleMs?: number;
}

type Failure = DeviceError | Problem | WriteRefused;
type ControlWaiter = { match: (p: Uint8Array) => boolean; reply: Deferred.Deferred<Uint8Array, DeviceError> };
type OnFile = (r: Reply) => void;

const fail = (message: string) => Effect.fail(new DeviceError({ message }));
/** Read a reply from the unit. One that doesn't parse is the unit's error, not the caller's. */
const parse = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => new DeviceError({ message: messageOf(e) }) });
const u16 = (p: Uint8Array, at: number) => p[at]! | (p[at + 1]! << 8);

/** A file on the host that the unit writes to. It comes back to fill in the header, so it seeks. */
class HostFile {
  private data = new Uint8Array(1 << 20);
  private size = 0;
  private at = 0;
  write(b: Uint8Array): number {
    const end = this.at + b.length;
    if (end > this.data.length) { const more = new Uint8Array(Math.max(end, this.data.length * 2)); more.set(this.data); this.data = more; }
    this.data.set(b, this.at);
    this.at = end;
    this.size = Math.max(this.size, end);
    return b.length;
  }
  seek(to: number): number { return (this.at = to); }
  bytes(): Uint8Array { return this.data.slice(0, this.size); }
}

export class Sp404Client {
  private deframer = new Deframer();
  /** The file exchange under way. */
  private pending: OnFile | null = null;
  /** The pattern render under way: the file the unit is writing, and what waits for it. */
  private rendering: { file: HostFile; done: Deferred.Deferred<void, DeviceError> } | null = null;
  /** The last exchange in line, done or not. */
  private line: Deferred.Deferred<void> | null = null;
  private lastSend = 0;
  private statusListeners: Listener<DeviceStatus>[] = [];
  private hitListeners: Listener<PadHit>[] = [];
  private errorListeners: Listener<number>[] = [];
  private lostListeners: Listener<string>[] = [];
  private settingsListeners: Listener<ProjectSettings>[] = [];
  private reloadListeners: Array<() => void> = [];
  private statusWaiters: Array<Deferred.Deferred<DeviceStatus, DeviceError>> = [];
  private controlWaiters: ControlWaiter[] = [];
  private errors: Array<{ t: number; code: number }> = [];
  /** Everything being waited for. If the link breaks no answer comes, so they fail then instead of at their timeouts. */
  private waiting = new Set<Deferred.Deferred<any, DeviceError>>();
  private started = false;
  /** Pad and settings commands act on the project the unit is in, so what depends on that and what changes it take turns. */
  private place = Semaphore.makeUnsafe(1);
  /** In another project for a moment, for a change or a look of ours. Not the person's doing. */
  away = false;
  last: DeviceStatus | undefined;
  /** Until when the unit may be loading the project it just switched to. */
  private loadingUntil = 0;
  /** The project it last said it has loaded, since the last switch. An empty one can be done before a status shows the switch. */
  private loaded: number | null = null;
  /** Why the link broke, if it did. Nothing sent after that arrives: open a new one. */
  lost: string | undefined;

  /**
   * The unit says it's in a project about a second before that project's pads are there. Until then they read as empty,
   * and a sample put on one is lost.
   */
  get loading(): boolean { return Date.now() < this.loadingUntil; }

  private constructor(private transport: Transport, private opts: Required<ClientOptions>, private poll: FiberHandle.FiberHandle<void, DeviceError>) {
    transport.onData((b) => this.onBytes(b));
    transport.onLost?.((why) => this.markLost(why));
  }

  /** A client for as long as the scope lasts. Closing it waits for the exchange under way, then lets the unit settle. */
  static make(transport: Transport, opts: ClientOptions = {}): Effect.Effect<Sp404Client, never, Scope.Scope> {
    return Effect.gen(function* () {
      // Added first, so it runs last: the poll stops, then the unit gets its quiet time.
      let made: Sp404Client | undefined;
      yield* Effect.addFinalizer(() => Effect.suspend(() => made?.settle() ?? Effect.void));
      const poll = yield* FiberHandle.make<void, DeviceError>();
      return (made = new Sp404Client(transport, { pollMs: opts.pollMs ?? 500, timeoutMs: opts.timeoutMs ?? 4000, closeDelayMs: opts.closeDelayMs ?? 3000, settleMs: opts.settleMs ?? 150, loadMs: opts.loadMs ?? 6000 }, poll));
    });
  }

  private settle(): Effect.Effect<void> {
    return this.inTurn(Effect.void).pipe(
      Effect.andThen(Effect.suspend(() => (this.lost !== undefined ? Effect.void : Effect.sleep(Math.max(0, this.lastSend + this.opts.closeDelayMs - Date.now()))))),
    );
  }

  onStatus(cb: Listener<DeviceStatus>) { this.statusListeners.push(cb); }
  onHit(cb: Listener<PadHit>) { this.hitListeners.push(cb); }
  onDeviceError(cb: Listener<number>) { this.errorListeners.push(cb); }
  /** Project settings, whenever the unit sends them: it does with every pad hit, and when asked. */
  onSettings(cb: Listener<ProjectSettings>) { this.settingsListeners.push(cb); }
  /** The unit says it loaded something again: a pad's sample was edited, deleted or moved, or a project was selected. */
  onReload(cb: () => void) { this.reloadListeners.push(cb); }
  /** Called once if the link breaks, or at once if it already has. */
  onLost(cb: Listener<string>) {
    if (this.lost !== undefined) cb(this.lost);
    else this.lostListeners.push(cb);
  }

  /** Start the status poll (keep-alive). */
  start(): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.started = true;
      const poll = this.sendControl(STATUS_POLL).pipe(Effect.repeat(Schedule.fixed(this.opts.pollMs)), Effect.asVoid);
      return FiberHandle.run(this.poll, poll, { startImmediately: true }).pipe(Effect.asVoid);
    });
  }

  setPollInterval(ms: number): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.opts.pollMs = ms;
      return this.started ? this.start() : Effect.void;
    });
  }

  status(): Effect.Effect<DeviceStatus, DeviceError> {
    return Effect.suspend(() => {
      const reply = Deferred.makeUnsafe<DeviceStatus, DeviceError>();
      this.statusWaiters.push(reply);
      return this.sendControl(STATUS_POLL).pipe(
        Effect.andThen(this.answer(reply, this.opts.timeoutMs, "no status reply: is the unit on and connected?")),
        Effect.ensuring(Effect.sync(() => { this.statusWaiters = this.statusWaiters.filter((w) => w !== reply); })),
      );
    });
  }

  private gone() {
    return new DeviceError({ message: `lost the 404 (${this.lost}). It was unplugged or turned off` });
  }

  /** Wait for an answer, for as long as the link lasts. */
  private answer<A>(reply: Deferred.Deferred<A, DeviceError>, ms: number, late: string): Effect.Effect<A, DeviceError> {
    return Effect.suspend(() => {
      this.waiting.add(reply);
      // Lost between asking and waiting. An answer that made it still counts.
      if (this.lost !== undefined) Deferred.doneUnsafe(reply, Effect.fail(this.gone()));
      return Deferred.await(reply).pipe(
        Effect.timeoutOrElse({ duration: ms, orElse: () => fail(late) }),
        Effect.ensuring(Effect.sync(() => { this.waiting.delete(reply); })),
      );
    });
  }

  private send(m: Message): Effect.Effect<void, DeviceError> {
    return Effect.suspend(() => (this.lost !== undefined ? Effect.fail(this.gone()) : this.write(m)));
  }

  private write(m: Message): Effect.Effect<void, DeviceError> {
    return Effect.try({
      try: () => {
        this.lastSend = Date.now();
        this.transport.write(encodeMessage(m));
      },
      catch: (e) => {
        this.markLost(messageOf(e));
        return this.gone();
      },
    });
  }

  private markLost(why: string) {
    if (this.lost !== undefined) return;
    this.lost = why;
    for (const w of [...this.waiting]) Deferred.doneUnsafe(w, Effect.fail(this.gone()));
    for (const l of this.lostListeners) l(why);
  }

  private sendControl(payload: number[]) {
    return this.send(payload.length <= 7 ? shortMessage(CH_CONTROL, payload) : longMessage(CH_CONTROL, payload));
  }

  private onBytes(b: Uint8Array) {
    this.deframer.push(b);
    for (const m of this.deframer.drain()) this.dispatch(m);
  }

  private dispatch(m: Message) {
    if (m.channel === CH_FILE) {
      if (m.short) return; // 7C acks and unsolicited notices
      if (this.rendering && this.serve(this.rendering.file, m.payload)) return;
      let r: Reply;
      try { r = parseReply(m.payload); } catch { return; }
      if (r.type === "ack") return;
      this.pending?.(r);
      return;
    }
    if (m.channel === CH_CONTROL) {
      if (m.payload[0] === 0x7d && this.settingsListeners.length) {
        let s: ProjectSettings | undefined;
        try { s = parseSettingsReply(m.payload); } catch {}
        if (s) for (const l of this.settingsListeners) l(s);
      }
      if (m.payload[0] === 0x1a) {
        // A bare 1A 00 only acknowledges a project switch. This is the end of one, or of an edit to a sample.
        if (m.payload.length >= 5) { this.loadingUntil = 0; this.loaded = m.payload[1]!; }
        for (const l of this.reloadListeners) l();
      }
      const rendered = renderResult(m.payload);
      if (rendered !== undefined) {
        if (this.rendering) Deferred.doneUnsafe(this.rendering.done, rendered === 0 ? Effect.void : fail(`the unit couldn't render the pattern (${rendered})`));
        return;
      }
      const w = this.controlWaiters.findIndex((x) => x.match(m.payload));
      if (w >= 0) {
        const [waiter] = this.controlWaiters.splice(w, 1);
        Deferred.doneUnsafe(waiter!.reply, Effect.succeed(m.payload));
        return;
      }
      const s = parseStatus(m.payload);
      if (s) {
        const hit = detectHit(this.last, s);
        if (this.last && this.last.project !== s.project) {
          this.loadingUntil = this.loaded === s.project ? 0 : Date.now() + this.opts.loadMs;
          this.loaded = null;
        }
        this.last = s;
        for (const l of this.statusListeners) l(s);
        for (const w of this.statusWaiters.splice(0)) Deferred.doneUnsafe(w, Effect.succeed(s));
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

  /**
   * One exchange on the file channel. `collect` gets each reply and returns something once it has them all. Always
   * runs to its end: an answer left behind would be taken for the answer to the next question.
   */
  private exchange<T>(what: string, send: Effect.Effect<void, DeviceError>, collect: (r: Reply) => T | undefined): Effect.Effect<T, DeviceError> {
    const run = Effect.suspend(() => {
      const answer = Deferred.makeUnsafe<T, DeviceError>();
      this.pending = (r) => {
        let done: Effect.Effect<T, DeviceError>;
        try {
          const out = collect(r);
          if (out === undefined) return;
          done = Effect.succeed(out);
        } catch (e) { done = Effect.fail(e instanceof DeviceError ? e : new DeviceError({ message: messageOf(e) })); }
        // Cleared first: finishing the answer can run straight on into the next exchange.
        this.pending = null;
        Deferred.doneUnsafe(answer, done);
      };
      return send.pipe(
        Effect.andThen(this.answer(answer, this.opts.timeoutMs, `timed out waiting for ${what}`)),
        Effect.ensuring(Effect.sync(() => { this.pending = null; })),
      );
    });
    return this.inTurn(run);
  }

  /**
   * One exchange with the unit at a time, strictly first come, first served. A semaphore would let a busy tool go
   * again ahead of whoever is waiting, like the pad names being read in the background.
   */
  private inTurn<A, E>(run: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.uninterruptible(Effect.suspend(() => {
      const before = this.line, done = (this.line = Deferred.makeUnsafe<void>());
      return Effect.andThen(before ? Deferred.await(before) : Effect.void, run).pipe(Effect.ensuring(Deferred.succeed(done, undefined)));
    }));
  }

  private call(what: string, payload: Uint8Array): Effect.Effect<Reply, DeviceError> {
    return this.exchange(what, this.send(longMessage(CH_FILE, payload)), (r) => r);
  }

  private statusCall = Effect.fnUntraced(function* (this: Sp404Client, what: string, payload: Uint8Array) {
    const r = yield* this.call(what, payload);
    if (r.type !== "status") return yield* fail(`unexpected data reply to ${what}`);
    if (r.result === -1) return yield* fail(`${what} refused (errno ${r.extra})`);
    return r.result;
  });

  /** Use a file or folder handle, and close it whatever happens. */
  private withHandle<A, E>(open: Effect.Effect<number, DeviceError>, use: (h: number) => Effect.Effect<A, E>, close: (h: number) => Effect.Effect<unknown, DeviceError>) {
    return Effect.acquireUseRelease(open, use, (h) => Effect.ignore(close(h)));
  }
  private withFile<A, E>(what: string, path: string, flags: number, use: (h: number) => Effect.Effect<A, E>) {
    return this.withHandle(this.statusCall(what, req.open(path, flags)), use, (h) => this.call("close", req.close(h)));
  }

  stat = Effect.fnUntraced(function* (this: Sp404Client, path: string): Effect.fn.Return<Stat | null, DeviceError> {
    const r = yield* this.call(`stat ${path}`, req.stat(path));
    if (r.type === "data") return yield* parse(() => parseStat(r.data));
    if (r.type === "status" && r.result === -1) return null;
    return yield* fail(`unexpected reply to stat ${path}`);
  });

  listDir(path: string): Effect.Effect<DirEntry[], DeviceError> {
    const entries = (dir: number) => Effect.gen({ self: this }, function* () {
      const out: DirEntry[] = [];
      for (let i = 0; i < 4096; i++) {
        const r = yield* this.call("readdir", req.readdir(dir));
        if (r.type !== "data") break;
        const e = yield* parse(() => parseDirEntry(r.data));
        if (e.name !== "." && e.name !== "..") out.push(e);
      }
      return out;
    });
    // The card closes enumerated handles itself and refuses closedir; that is fine.
    return this.withHandle(this.statusCall(`opendir ${path}`, req.opendir(path)), entries, (dir) => this.call("closedir", req.closedir(dir)));
  }

  private read(handle: number, count: number): Effect.Effect<Uint8Array, DeviceError> {
    return Effect.suspend(() => {
      const parts: Uint8Array[] = [];
      return this.exchange("read", this.send(longMessage(CH_FILE, req.read(handle, count))), (r) => {
        if (r.type === "status") {
          if (r.result === -1) throw new DeviceError({ message: "read refused" });
          return concat(parts);
        }
        if (r.type === "data") {
          parts.push(r.data);
          return r.last ? concat(parts) : undefined;
        }
        return undefined;
      });
    });
  }

  readFile = Effect.fnUntraced(function* (this: Sp404Client, path: string, maxBytes = 64 << 20): Effect.fn.Return<Uint8Array, DeviceError> {
    const st = yield* this.stat(path);
    if (!st) return yield* fail(`no such file: ${path}`);
    if (st.isDir) return yield* fail(`is a directory: ${path}`);
    if (st.size > maxBytes) return yield* fail(`${path} is ${st.size} bytes, over the ${maxBytes}-byte limit`);
    return yield* this.withFile(`open ${path}`, path, OpenFlags.ReadOnly, (h) => Effect.gen({ self: this }, function* () {
      const parts: Uint8Array[] = [];
      let got = 0;
      while (got < st.size) {
        const chunk = yield* this.read(h, Math.min(0x20000, st.size - got));
        if (chunk.length === 0) break;
        parts.push(chunk);
        got += chunk.length;
      }
      return concat(parts);
    }));
  });

  /** Read the first `count` bytes of a file (e.g. an SMP header). */
  readHead = Effect.fnUntraced(function* (this: Sp404Client, path: string, count: number): Effect.fn.Return<Uint8Array | null, DeviceError> {
    const st = yield* this.stat(path);
    if (!st || st.isDir) return null;
    return yield* this.withFile(`open ${path}`, path, OpenFlags.ReadOnly, (h) => this.read(h, Math.min(count, st.size)));
  });

  /** Write a whole file (create/truncate), then verify its size. Firmware paths are refused (safety.ts). */
  writeFile = Effect.fnUntraced(function* (this: Sp404Client, path: string, data: Uint8Array): Effect.fn.Return<void, Failure> {
    yield* assertWritable(path);
    yield* this.ensureParent(path);
    yield* this.withFile(`open ${path} for writing`, path, OpenFlags.CreateTruncateReadWrite, (h) => Effect.gen({ self: this }, function* () {
      let off = 0;
      while (off < data.length) {
        const batch: Uint8Array[] = [];
        while (batch.length < WRITE_BATCH && off < data.length) {
          batch.push(data.subarray(off, off + CHUNK));
          off += CHUNK;
        }
        const expected = batch.reduce((n, c) => n + c.length, 0);
        const sendAll = Effect.forEach(batch, (c, i) => this.send(longMessage(CH_FILE, req.write(h, c, i === batch.length - 1))), { discard: true });
        const written = yield* this.exchange("write", sendAll, (r) => (r.type === "status" ? r.result : undefined));
        if (written !== expected) return yield* fail(`write accepted ${written} of ${expected} bytes`);
      }
    }));
    const st = yield* this.stat(path);
    if (!st || st.size !== data.length) return yield* fail(`verify failed for ${path}: size ${st?.size} != ${data.length}`);
  });

  /** Delete a file. Missing files are fine. Firmware paths are refused. */
  deleteFile(path: string): Effect.Effect<boolean, Failure> {
    return assertWritable(path).pipe(
      Effect.andThen(this.call(`unlink ${path}`, req.unlink(path))),
      Effect.map((r) => r.type === "status" && r.result !== -1),
    );
  }

  mkdir = Effect.fnUntraced(function* (this: Sp404Client, path: string): Effect.fn.Return<void, Failure> {
    yield* assertWritable(path);
    if (yield* this.stat(path)) return;
    yield* this.ensureParent(path);
    yield* this.call(`mkdir ${path}`, req.mkdir(path));
  });

  private ensureParent = Effect.fnUntraced(function* (this: Sp404Client, path: string): Effect.fn.Return<void, Failure> {
    const parent = path.replace(/\/[^/]*$/, "");
    if (!parent || parent === path || /^SD:$/.test(parent) || parent === "ROLAND") return;
    if (!(yield* this.stat(parent))) yield* this.mkdir(parent);
  });

  /** Select a project (1-16) and wait until the unit has loaded it. */
  selectProject(project1: number): Effect.Effect<void, DeviceError> {
    return this.place.withPermit(this.select(project1));
  }

  private select = Effect.fnUntraced(function* (this: Sp404Client, project1: number): Effect.fn.Return<void, DeviceError> {
    const there = Effect.map(this.status(), (s) => s.project === project1 - 1);
    if (!(yield* there)) {
      yield* this.sendControl(selectProject(project1 - 1));
      const deadline = Date.now() + this.opts.timeoutMs;
      do {
        if (Date.now() >= deadline) return yield* fail(`unit did not switch to project ${project1}`);
        yield* Effect.sleep(150);
      } while (!(yield* there));
    }
    while (this.loading) {
      yield* Effect.sleep(150);
      if (!(yield* there)) return yield* fail(`the unit left project ${project1} while it was loading`);
    }
  });

  /** Run `use` with the project and bank (0-based) the unit is in. Nothing here switches projects meanwhile. */
  whereItIs<A, E>(use: (project1: number, bank: number) => Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return this.place.withPermit(Effect.flatMap(this.status(), (s) => use(s.project + 1, s.bank)));
  }

  /** Run `use` in `there`, then go back. */
  private visit<A, E>(there: number, back: number, use: Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return Effect.acquireUseRelease(
      Effect.suspend(() => { this.away = true; return this.select(there); }).pipe(Effect.onError(() => Effect.sync(() => { this.away = false; }))),
      () => use,
      () => Effect.ensuring(this.select(back), Effect.sync(() => { this.away = false; })),
    );
  }

  /**
   * Run `use` while `project1` is the current project, then go back to where the unit was.
   * Pad and project-settings commands only act on the current project.
   */
  inProject<A, E>(project1: number, use: Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return this.whereItIs((current): Effect.Effect<A, E | DeviceError> => (current === project1 ? use : this.visit(project1, current, use)));
  }

  /**
   * Run `use` (file writes) so that the unit reloads `project1` afterwards: it keeps the current
   * project's patterns, settings and pictures in memory, so switch away, write, and switch back
   * (SparkyMK2 docs/re/04-patterns.md). Playback stops during the switch.
   */
  withReload<A, E>(project1: number, use: Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return this.whereItIs((current): Effect.Effect<A, E | DeviceError> => (current !== project1 ? use : this.visit(project1 === 16 ? 15 : project1 + 1, project1, use)));
  }

  /** Write a pattern so the unit hears it (see withReload). */
  writePatternLive(project1: number, path: string, data: Uint8Array): Effect.Effect<void, Failure> {
    return Effect.andThen(assertWritable(path), this.withReload(project1, this.writeFile(path, data)));
  }

  // ---------------------------------------------------------------- channel 5 requests

  /** Send a control payload that isn't answered. */
  private tell(payload: number[]): Effect.Effect<void, DeviceError> {
    return this.inTurn(this.sendControl(payload));
  }

  /** Send a control payload and wait for the reply `match` accepts. Takes turns with file requests. */
  control(what: string, payload: number[], match: (p: Uint8Array) => boolean, timeoutMs = this.opts.timeoutMs): Effect.Effect<Uint8Array, DeviceError> {
    return this.inTurn(this.ask(what, payload, match, timeoutMs));
  }

  /** The same, for something that already has its turn. */
  private ask(what: string, payload: number[], match: (p: Uint8Array) => boolean, timeoutMs = this.opts.timeoutMs): Effect.Effect<Uint8Array, DeviceError> {
    return Effect.suspend(() => {
      const waiter: ControlWaiter = { match, reply: Deferred.makeUnsafe() };
      this.controlWaiters.push(waiter);
      return this.sendControl(payload).pipe(
        Effect.andThen(this.answer(waiter.reply, timeoutMs, `timed out waiting for the unit to answer ${what}`)),
        Effect.ensuring(Effect.sync(() => { this.controlWaiters = this.controlWaiters.filter((w) => w !== waiter); })),
      );
    });
  }

  /**
   * Have the unit render a pattern of the current project, and return the WAV. It takes as long as the pattern does
   * (`ms`), and the unit is silent and busy meanwhile. It stops rendering if it isn't polled, so the poll has to run.
   */
  renderPattern(slot: number, ms: number): Effect.Effect<Uint8Array, DeviceError> {
    return this.inTurn(Effect.suspend(() => {
      const now = (this.rendering = { file: new HostFile(), done: Deferred.makeUnsafe<void, DeviceError>() });
      const control = (op: number) => this.ask("a pattern render", render(slot, op), (p) => isRenderReply(p, op));
      return this.sendControl(bracketBegin(0)).pipe(
        Effect.andThen(control(RENDER_BEGIN)),
        Effect.andThen(this.sendControl(render(slot, RENDER_PATTERN))),
        // Its load on the unit varies, and the file has to come over too.
        Effect.andThen(this.answer(now.done, ms * 1.5 + 15000, "the unit didn't finish rendering the pattern")),
        Effect.ensuring(Effect.ignore(control(RENDER_END))),
        Effect.ensuring(Effect.ignore(this.sendControl(BRACKET_END))),
        Effect.ensuring(Effect.sync(() => { this.rendering = null; })),
        Effect.map(() => now.file.bytes()),
      );
    }));
  }

  /** Give up on the render under way, if there is one. */
  stopRender(): boolean {
    if (!this.rendering) return false;
    Deferred.doneUnsafe(this.rendering.done, fail("stopped before it played"));
    return true;
  }

  /** Do what the unit asks of the file it writes here. False if this isn't a request. */
  private serve(file: HostFile, payload: Uint8Array): boolean {
    let r;
    try { r = parseRequest(payload); } catch { return false; }
    const result = r.op === Op.Write ? file.write(r.tail.subarray(0, r.second)) : r.op === Op.Seek ? file.seek(r.second) : -1;
    Effect.runFork(Effect.ignore(Effect.andThen(this.send(shortMessage(CH_FILE, HOST_ACK)), this.send(longMessage(CH_FILE, hostReply(result))))));
    return true;
  }

  /** Run an edit and fail if the unit pushes an error for it (it acknowledges failed edits with 0). */
  private edit<A, E>(what: string, run: Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return Effect.gen({ self: this }, function* () {
      const t0 = yield* Clock.currentTimeMillis;
      const out = yield* run;
      if (this.opts.settleMs) yield* Effect.sleep(this.opts.settleMs);
      const err = this.errors.find((e) => e.t >= t0);
      if (err) return yield* fail(`the unit reported an error for ${what}: ${DEVICE_ERRORS[err.code] ?? "code"} (${err.code})`);
      return out;
    });
  }

  private replyTo = (cmd: number) => (p: Uint8Array) => p[0] === cmd;

  readPad(pad: number): Effect.Effect<PadBlock, DeviceError> {
    return this.control(`pad block ${pad}`, readPadBlock(pad), (r) => r[0] === 0x1e && r.length >= 3 && u16(r, 1) === pad).pipe(Effect.flatMap((p) => parse(() => parseBlock(p))));
  }

  /** Set parameters on a pad (0-159) or, with target FFFF, project-wide. Each is echoed back. */
  setParams(target: number, params: SetParam[]): Effect.Effect<void, DeviceError> {
    return this.edit(`set parameters on ${target === GLOBAL_TARGET ? "the project" : `pad ${target}`}`,
      Effect.forEach(params, ({ id, value }) => this.control(`set parameter 0x${id.toString(16)}`, setParam(id, target, value), (r) => r[0] === 0x01 && r[1] === (id & 0xff) && u16(r, 3) === target), { discard: true }));
  }

  setPadName(pad: number, name: string): Effect.Effect<void, DeviceError> {
    return Effect.asVoid(this.control(`pad name ${pad}`, setPadName(pad, name), (r) => r[0] === 0x02 && u16(r, 1) === pad));
  }

  /** Renames the current project (the unit ignores the project number). */
  setProjectName(project1: number, name: string): Effect.Effect<void, DeviceError> {
    return Effect.asVoid(this.control("project name", setProjectName(project1 - 1, name), this.replyTo(0x35)));
  }

  projectSettings(project1: number): Effect.Effect<ProjectSettings, DeviceError> {
    return this.control(`project ${project1} settings`, projectSettings(project1 - 1), (r) => r[0] === 0x7d && r[1] === project1 - 1)
      .pipe(Effect.flatMap((p) => (isBareSettingsReply(p) ? this.savedProjectSettings(project1) : parse(() => parseSettingsReply(p)))));
  }

  /** Of a project the unit isn't in. It saves them when it leaves one. */
  private savedProjectSettings = Effect.fnUntraced(function* (this: Sp404Client, project1: number): Effect.fn.Return<ProjectSettings, DeviceError> {
    const path = `${yield* parse(() => projectDir(project1))}/PADCONF.BIN`;
    if (!(yield* this.stat(path))) return newProject(project1);
    const bytes = yield* this.readFile(path);
    return yield* parse(() => savedSettings(bytes, project1));
  });

  /** The unit answers first and deletes after that. With many in a row it gets behind, so wait until the pad is empty. */
  deletePadSample = Effect.fnUntraced(function* (this: Sp404Client, pad: number): Effect.fn.Return<void, DeviceError> {
    yield* this.edit(`delete pad ${pad}`, this.control(`delete pad ${pad}`, deletePad(pad), this.replyTo(0x11)));
    const deadline = Date.now() + this.opts.timeoutMs;
    while (!isEmpty(yield* this.readPad(pad))) {
      if (Date.now() >= deadline) return yield* fail(`the unit didn't delete pad ${pad}`);
      yield* Effect.sleep(50);
    }
  });

  /** Truncate / normalize / emphasis: destructive edits the unit does to the sample itself. */
  padOperation(op: "truncate" | "normalize" | "emphasis", pad: number): Effect.Effect<void, DeviceError> {
    const [payload, reply] = op === "truncate" ? [truncatePad(pad), 0x18] : op === "normalize" ? [normalizePad(pad), 0x23] : [emphasisPad(pad), 0x29];
    const run = this.control(`${op} pad ${pad}`, payload, this.replyTo(reply), 30000);
    return Effect.asVoid(this.edit(`${op} pad ${pad}`, op === "truncate" ? run : this.bracket(0, run)));
  }

  /** Between a begin and an end message, as the official app sends them. The end always goes out. */
  private bracket<A, E>(kind: number, use: Effect.Effect<A, E>): Effect.Effect<A, E | DeviceError> {
    return Effect.acquireUseRelease(this.tell(bracketBegin(kind)), () => use, () => this.tell(BRACKET_END));
  }

  /** Drag a pad onto another: overwrite (the source becomes empty) or exchange. */
  movePad(src: number, dst: number, mode: "overwrite" | "exchange"): Effect.Effect<void, DeviceError> {
    return Effect.asVoid(this.edit(`move pad ${src} to ${dst}`, this.control("move pad", movePad(src, dst, mode === "exchange" ? 1 : 0), this.replyTo(0x15))));
  }

  /** Select a pad, as the app does. Selecting a bank selects its first pad, so the pad comes second. */
  private selectPad(pad: number): Effect.Effect<void, DeviceError> {
    return this.setParams(GLOBAL_TARGET, [{ id: ID_BANK, value: pad >> 4 }, { id: ID_PAD, value: pad & 15 }]);
  }

  /**
   * Audition a pad over the serial link (no MIDI needed). It's let go of even if the wait is cut short. The unit selects
   * the pad too, but DOOM OS plays the one that was selected before, so it's selected first.
   */
  preview(pad: number, ms: number): Effect.Effect<void, DeviceError> {
    return Effect.andThen(this.selectPad(pad), Effect.acquireUseRelease(
      this.control(`preview pad ${pad}`, previewStart(pad), this.replyTo(0x0e)),
      () => Effect.sleep(ms),
      () => Effect.asVoid(this.control(`stop preview ${pad}`, previewStop(pad), this.replyTo(0x0f))),
    ));
  }

  /**
   * Put a sample on a pad of the current project, the way the official app imports
   * (03-parameters.md / 02-files.md): prepare the pad, write the SMP, send the pad block,
   * commit. Returns the block the unit reports afterwards.
   */
  loadSample(pad: number, smpPath: string, smp: Uint8Array, block: PadBlock): Effect.Effect<PadBlock, Failure> {
    const load = Effect.gen({ self: this }, function* () {
      yield* this.control("prepare pad", prepareImport(pad), this.replyTo(0x11));
      yield* this.control("prepare sample write", BEFORE_SAMPLE_WRITE, this.replyTo(0x1d));
      yield* Effect.ignore(this.deleteFile(smpPath.replace(/\.SMP$/i, ".TMP")));
      yield* Effect.ignore(this.deleteFile(smpPath));
      yield* this.writeFile(smpPath, smp);
      yield* this.tell([...(yield* attempt(() => encodeBlock(block, IMPORT_BLOCK_LEN)))]);
      yield* this.control("commit pad", commitPad(pad), (r) => r[0] === 0x1f && u16(r, 1) === pad);
    });
    const check = Effect.flatMap(Effect.suspend(() => this.readPad(pad)), (after) => (sampleBytes(after) === smp.length ? Effect.succeed(after)
      : fail(`the unit took the sample for pad ${pad} but didn't keep it. Try again`)));
    return Effect.andThen(assertWritable(smpPath), this.edit(`load a sample onto pad ${pad}`, Effect.andThen(this.bracket(0xa0, load), check)));
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
