/**
 * Session recordings: what an agent asked for, what 404-agent made of it, and what went to the unit and came back.
 * They're for finding out afterwards what happened, so they're made all the time, unless they're turned off.
 *
 * A recording is a file of JSON lines (Entry) on this computer. It starts with the first call, and ends once there hasn't
 * been one for half an hour. Every 404-agent here writes to the same one, so a session with several agents, or with
 * `404-agent undo` in the middle, reads as one story. `run` says which process wrote a line.
 *
 * Whichever way a call comes in (a server, stdio, `404-agent call`), it's written down where the MCP server gets it
 * (mcp.ts), and what it does to the unit where that leaves this program (wire.ts). Nothing in between has to help.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Fiber } from "effect";
import { messageOf } from "../errors";
import type { LiveEvent } from "../live/events";

export type EntryBody =
  | { type: "start"; version: string; via: Via; system: string; simulated: boolean; firmware: string; test?: true }
  /** What was asked for, exactly as it came. */
  | { type: "call"; call: string; from: string; tool: string; args: unknown }
  /** Inputs the tool doesn't have. It never saw them, and the agent wasn't told. */
  | { type: "ignored"; call: string; inputs: string[] }
  /** What 404-agent is about to change, in its own words, and the history keys that covers. */
  | { type: "change"; call: string | null; label: string; keys: string[] }
  | ({ type: "sent"; call: string } & Wire)
  | ({ type: "got"; call: string } & Wire)
  | { type: "answer"; call: string; ms: number; isError?: true; cancelled?: true; text: string[]; leftOut?: number }
  | { type: "event"; event: Omit<LiveEvent, "name"> }
  | { type: "log"; message: string };
export type Entry = EntryBody & { at: string; run: string };

/** One message on a cable. `hex` is all of it, or its start if it's long: then `sha256` is of all of it. */
export interface Wire { port: "serial" | "midi"; what: string; writes?: true; bytes: number; hex: string; sha256?: string }

/** How agents reach this process. */
export type Via = "link" | "mcp" | "command line";

export interface RecorderOptions {
  dir: () => string;
  /** Asked at every call, so that turning it off or on needs no restart. */
  on: () => boolean;
  about: Omit<Extract<EntryBody, { type: "start" }>, "type">;
  log?: (m: string) => void;
}

/** The call that the running code works for. It goes along into everything a tool does, also what it leaves running. */
export const CurrentCall = Context.Reference<string | null>("404-agent/sessions/CurrentCall", { defaultValue: () => null });
export const currentCall = (): string | null => Fiber.getCurrent()?.getRef(CurrentCall) ?? null;
/** For what a call sets off but isn't about it, like opening the unit and watching it from then on. */
export const forNobody = Effect.provideService(CurrentCall, null);

export const EXTENSION = ".jsonl";
/** A session is over after this long without a call. */
const IDLE_MS = 30 * 60_000;
/** All recordings together. The oldest go first. An evening of beats is a few MB. */
const KEEP_BYTES = 200 << 20;
/** A call that reads thousands of files keeps this many messages. What it writes is always kept. */
const MOST_WIRE = 2000;

interface Open { t0: number; wire: number; leftOut: number; leaving: boolean }

export class Recorder {
  readonly run = crypto.randomUUID().slice(0, 4);
  private file: string | null = null;
  private lastCall = -Infinity;
  private lines: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private calls = new Map<string, Open>();
  private made = 0;
  private failed = false;

  constructor(private o: RecorderOptions) {}

  /** A call came in. Its id goes with everything it does (CurrentCall). Null if recording is off. */
  begin(from: string | undefined, tool: string, args: unknown): string | null {
    if (!this.o.on()) { this.flush(); this.file = null; return null; }
    const t0 = Date.now(), id = `${this.run}-${++this.made}`;
    this.keep(() => {
      if (!this.file || t0 - this.lastCall > IDLE_MS) this.open(t0);
      this.lastCall = t0;
    });
    this.calls.set(id, { t0, wire: 0, leftOut: 0, leaving: false });
    this.add({ type: "call", call: id, from: from || this.o.about.via, tool, args });
    // Written now, so it's there if this turns out to be the call that takes the program down.
    this.flush();
    return id;
  }

  end(id: string, answer: { text: string[]; isError?: boolean; cancelled?: boolean }): void {
    const c = this.calls.get(id);
    if (!c) return;
    this.calls.delete(id);
    const now = Date.now();
    this.lastCall = now;
    this.add({ type: "answer", call: id, ms: now - c.t0, ...(answer.isError ? { isError: true } : {}), ...(answer.cancelled ? { cancelled: true } : {}), text: answer.text, ...(c.leftOut ? { leftOut: c.leftOut } : {}) });
    this.flush();
  }

  /** Record something that isn't a tool, like `404-agent undo`, as if it were one. */
  during<A, E, R>(tool: string, args: unknown, run: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const id = this.begin(undefined, tool, args);
      if (!id) return run;
      return run.pipe(
        Effect.tap((a) => Effect.sync(() => this.end(id, { text: [JSON.stringify(a) ?? ""] }))),
        Effect.tapError((e) => Effect.sync(() => this.end(id, { text: [messageOf(e)], isError: true }))),
        Effect.ensuring(Effect.sync(() => this.end(id, { text: [], cancelled: true }))),
        Effect.provideService(CurrentCall, id),
      );
    });
  }

  /** Whether a call is still being answered. */
  busy(id: string): boolean { return this.calls.has(id); }

  /** Something on a cable, for this call. `w` is only made if it's kept. */
  wire(type: "sent" | "got", call: string, writes: boolean, w: () => Wire): void {
    const c = this.calls.get(call);
    if (c) {
      // An answer is kept if what it answers was.
      if (type === "sent") c.leaving = c.wire >= MOST_WIRE && !writes;
      if (c.leaving) { c.leftOut++; return; }
      c.wire++;
    }
    this.add({ type, call, ...w(), ...(writes ? { writes } : {}) });
  }

  /** Something that happened on the unit or here. Without the pad's name: at this moment that can be an old one. */
  event(e: LiveEvent): void {
    const { name: _, ...event } = e as LiveEvent & { name?: string };
    this.add({ type: "event", event });
  }

  /** Nothing but a call starts a recording, so this is for during a session only. */
  add(e: EntryBody): void {
    if (!this.file || Date.now() - this.lastCall > IDLE_MS && !this.calls.size) return;
    this.write(e);
  }

  private write(e: EntryBody) {
    this.lines.push(JSON.stringify({ at: new Date().toISOString(), run: this.run, ...e }));
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 200);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const lines = this.lines.splice(0), { file } = this;
    if (file && lines.length) this.keep(() => appendFileSync(file, lines.join("\n") + "\n", { mode: 0o600 }));
  }

  /** Recording is never a reason for a call to fail. */
  private keep(f: () => void) {
    try { f(); this.failed = false; } catch (e) {
      if (!this.failed) this.o.log?.(`(can't record this session: ${messageOf(e)})`);
      this.failed = true;
      // The next call starts over, also if somebody deleted the folder.
      this.file = null;
    }
  }

  /** Join the session another 404-agent is recording, or start one. */
  private open(now: number) {
    this.flush();
    const dir = this.o.dir();
    const old = recordings(dir), newest = old.at(-1);
    const join_ = newest && newest.file !== this.file && now - newest.changed <= IDLE_MS;
    this.file = join_ ? newest.file : join(dir, `${stamp(now)}${EXTENSION}`);
    if (!join_) {
      let total = old.reduce((n, r) => n + r.bytes, 0);
      for (const r of old) { if (total <= KEEP_BYTES) break; rmSync(r.file, { force: true }); total -= r.bytes; }
    }
    this.write({ type: "start", ...this.o.about });
  }
}

export interface Recording { name: string; file: string; changed: number; bytes: number }

/** The recordings in a folder, oldest first. */
export function recordings(dir: string): Recording[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return readdirSync(dir).filter((f) => f.endsWith(EXTENSION)).sort().map((f) => {
    const file = join(dir, f), st = statSync(file);
    return { name: f.slice(0, -EXTENSION.length), file, changed: st.mtimeMs, bytes: st.size };
  });
}

/** The time here, as a file name that sorts and that Windows takes. */
function stamp(t: number): string {
  const d = new Date(t), two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
}
