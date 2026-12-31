/**
 * The live timeline of a session: everything that happens on the unit (pad hits, knobs and
 * other MIDI, transport, selection changes) and everything the connected agent does to it,
 * in one sequenced log. Readers poll with a cursor (`since`) or long-poll (`wait`).
 */
import { Deferred, Effect } from "effect";
import type { HandChange } from "./view";

export type LiveEventBody =
  | { type: "pad"; pad: string; name: string; velocity: number | null; source: "midi" | "serial" | "fake" }
  | { type: "midi"; kind: "cc"; channel: number; controller: number; value: number }
  | { type: "midi"; kind: "program"; channel: number; program: number }
  | { type: "midi"; kind: "chromatic"; channel: number; semitone: number; velocity: number }
  | { type: "transport"; kind: "start" | "stop" | "continue" }
  | { type: "selection"; project: number; bank: string; pad: string; name: string }
  | ({ type: "changed" } & HandChange)
  | { type: "agent"; action: string; detail?: unknown }
  | { type: "device-error"; code: number }
  | { type: "connection"; state: string; detail?: string };

export type LiveEvent = LiveEventBody & { seq: number; t: number };
export type LiveEventType = LiveEvent["type"];

export class EventLog {
  private events: LiveEvent[] = [];
  private nextSeq = 1;
  private waiters = new Set<Deferred.Deferred<void>>();

  /** Hears each event as it happens. */
  onEvent?: (e: LiveEvent) => void;

  constructor(private readonly max = 20000) {}

  push(e: LiveEventBody, t = Date.now()): LiveEvent {
    const ev = { ...e, seq: this.nextSeq++, t } as LiveEvent;
    this.events.push(ev);
    this.onEvent?.(ev);
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max);
    for (const w of [...this.waiters]) Deferred.doneUnsafe(w, Effect.void);
    return ev;
  }

  /** The cursor to pass next time to get only newer events. */
  get cursor(): number {
    return this.nextSeq - 1;
  }

  since(seq: number, opts: { limit?: number; types?: LiveEventType[] } = {}): LiveEvent[] {
    const types = opts.types?.length ? new Set(opts.types) : null;
    const out = this.events.filter((e) => e.seq > seq && (!types || types.has(e.type)));
    return opts.limit && out.length > opts.limit ? out.slice(out.length - opts.limit) : out;
  }

  /** The newest `n` events of a type, oldest first. */
  latest(type: LiveEventType, n: number): LiveEvent[] {
    return this.events.filter((e) => e.type === type).slice(-n);
  }

  /** Events with t >= from (ms epoch). */
  window(from: number, types?: LiveEventType[]): LiveEvent[] {
    return this.events.filter((e) => e.t >= from && (!types || types.includes(e.type)));
  }

  /**
   * The matching events newer than `seq`, as soon as there's at least one. Empty after `timeoutMs` without any.
   * With `quietMs`, it goes on until that long has passed with nothing new, so a phrase comes back whole.
   */
  wait(seq: number, timeoutMs: number, types?: LiveEventType[], quietMs = 0): Effect.Effect<LiveEvent[]> {
    const next: Effect.Effect<LiveEvent[]> = Effect.suspend(() => {
      const got = this.since(seq, { types }), left = got.length ? got.at(-1)!.t + quietMs - Date.now() : Infinity;
      if (left <= 0) return Effect.succeed(got);
      const more = Deferred.makeUnsafe<void>();
      this.waiters.add(more);
      const heard = Deferred.await(more).pipe(Effect.ensuring(Effect.sync(() => { this.waiters.delete(more); })));
      return Effect.andThen(left === Infinity ? heard : Effect.raceFirst(heard, Effect.sleep(left)), next);
    });
    return next.pipe(Effect.timeoutOrElse({ duration: Math.max(0, timeoutMs), orElse: () => Effect.sync(() => this.since(seq, { types })) }));
  }
}
