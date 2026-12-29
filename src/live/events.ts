/**
 * The live timeline of a session: everything that happens on the unit (pad hits, knobs and
 * other MIDI, transport, selection changes) and everything the connected agent does to it,
 * in one sequenced log. Readers poll with a cursor (`since`) or long-poll (`wait`).
 */

export type LiveEventBody =
  | { type: "pad"; pad: string; name: string; velocity: number | null; source: "midi" | "serial" | "fake" }
  | { type: "midi"; kind: "cc"; channel: number; controller: number; value: number }
  | { type: "midi"; kind: "program"; channel: number; program: number }
  | { type: "midi"; kind: "chromatic"; channel: number; semitone: number; velocity: number }
  | { type: "transport"; kind: "start" | "stop" | "continue" }
  | { type: "selection"; project: number; bank: string; pad: string; name: string }
  | { type: "agent"; action: string; detail?: unknown }
  | { type: "device-error"; code: number }
  | { type: "connection"; state: string; detail?: string };

export type LiveEvent = LiveEventBody & { seq: number; t: number };
export type LiveEventType = LiveEvent["type"];

export class EventLog {
  private events: LiveEvent[] = [];
  private nextSeq = 1;
  private waiters = new Set<() => void>();

  constructor(private readonly max = 20000) {}

  push(e: LiveEventBody, t = Date.now()): LiveEvent {
    const ev = { ...e, seq: this.nextSeq++, t } as LiveEvent;
    this.events.push(ev);
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max);
    for (const w of [...this.waiters]) w();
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

  /** Events with t >= from (ms epoch). */
  window(from: number, types?: LiveEventType[]): LiveEvent[] {
    return this.events.filter((e) => e.t >= from && (!types || types.includes(e.type)));
  }

  /** Resolve once at least one matching event newer than `seq` exists, after `timeoutMs`, or when `signal` aborts. */
  async wait(seq: number, timeoutMs: number, types?: LiveEventType[], signal?: AbortSignal): Promise<LiveEvent[]> {
    const now = this.since(seq, { types });
    if (now.length || timeoutMs <= 0 || signal?.aborted) return now;
    return new Promise((resolve) => {
      const done = () => {
        const got = this.since(seq, { types });
        if (!got.length && !timedOut) return;
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener("abort", stop);
        resolve(got);
      };
      const stop = () => { timedOut = true; done(); };
      let timedOut = false;
      const timer = setTimeout(stop, timeoutMs);
      this.waiters.add(done);
      signal?.addEventListener("abort", stop);
    });
  }
}
