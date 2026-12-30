/** A clock for tests where time matters: takes, clicks, listens, timeouts, polls. */
import { setSystemTime, spyOn } from "bun:test";

const HOUR = 3_600_000;

export interface Clock {
  /** ms epoch on this clock, as Date.now() says it. */
  now(): number;
  /** Let `ms` go by. */
  pass(ms: number): Promise<void>;
  /** Let time go by until `what` is done, and not a ms longer. For anything that waits or plays. */
  until<A>(what: Promise<A>): Promise<A>;
  /** Do something `ms` from now, like hitting a pad. */
  in(ms: number, act: () => void): void;
}

/** What setTimeout and setInterval hand out here. */
class Timer {
  constructor(public at: number, readonly act: () => void, readonly every?: number) {}
  ref() { return this; }
  unref() { return this; }
  hasRef() { return true; }
}

let running = false;
/** Whether time is a test's own right now. */
export const onOwnClock = () => running;

/**
 * Run `body` on a clock of its own. The real code runs, with its timers, Date and performance.now on that clock. Time
 * only moves when `body` says so, one timer at a time, and only once everything the last one set off has finished. So
 * every timer fires exactly when it's due, however busy the machine is. In real time a busy machine runs timers late,
 * and tens of ms late is a different take.
 *
 * For code in this process only: another process, a worker or a port doesn't know about this clock. Timers still
 * waiting at the end never fire.
 */
export async function onClock<A>(body: (clock: Clock) => Promise<A>): Promise<A> {
  if (running) throw new Error("already on a test's clock");
  // An hour ago, so that afterwards nothing that happened here lies in the future.
  const start = Date.now() - HOUR, real = { setImmediate, clearImmediate, clearTimeout };
  let now = start, seed = 7;
  const timers = new Set<Timer>(), soon = new Set<unknown>();

  const set = (t: Timer) => { timers.add(t); return t; };
  const clear = (t: unknown) => { if (t instanceof Timer) timers.delete(t); else real.clearTimeout(t as never); };
  const moveTo = (t: number) => {
    if (t - start > HOUR) throw new Error("an hour went by on the test's clock, and what it waits for hasn't happened");
    setSystemTime(Math.floor(now = Math.max(now, t)));
  };
  /** Let everything that needs no more time finish. */
  const settle = async () => {
    do await new Promise<void>((done) => { real.setImmediate(done); }); while (soon.size);
  };
  /** Fire the next timer due by `end`, if there is one. Equal times go in the order they were set. */
  const step = async (end: number): Promise<boolean> => {
    let next: Timer | undefined;
    for (const t of timers) if (t.at <= end && (!next || t.at < next.at)) next = t;
    if (!next) return false;
    moveTo(next.at);
    timers.delete(next);
    if (next.every !== undefined) { next.at += next.every; timers.add(next); }
    next.act();
    await settle();
    return true;
  };

  const clock: Clock = {
    now: () => Math.floor(now),
    in: (ms, act) => { set(new Timer(now + ms, act)); },
    async pass(ms) {
      const end = now + ms;
      await settle();
      while (await step(end));
      moveTo(end);
    },
    async until(what) {
      let done = false;
      const end = () => { done = true; };
      what.then(end, end);
      await settle();
      while (!done) if (!(await step(Infinity))) throw new Error("nothing left on the test's clock to wait for");
      return what;
    },
  };

  const mocks = [
    spyOn(globalThis, "setTimeout").mockImplementation(((act: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) => set(new Timer(now + Math.max(1, ms), () => act(...a)))) as never),
    spyOn(globalThis, "setInterval").mockImplementation(((act: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) => set(new Timer(now + Math.max(1, ms), () => act(...a), Math.max(1, ms)))) as never),
    spyOn(globalThis, "clearTimeout").mockImplementation(clear as never),
    spyOn(globalThis, "clearInterval").mockImplementation(clear as never),
    // These take no time, but time has to wait for them.
    spyOn(globalThis, "setImmediate").mockImplementation(((act: (...a: unknown[]) => void, ...a: unknown[]) => {
      const t: unknown = real.setImmediate(() => { soon.delete(t); act(...a); });
      soon.add(t);
      return t;
    }) as never),
    spyOn(globalThis, "clearImmediate").mockImplementation(((t: unknown) => { soon.delete(t); real.clearImmediate(t as never); }) as never),
    spyOn(performance, "now").mockImplementation(() => now - start),
    spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(Math.round((now - start) * 1e6))),
    // The simulated player's looseness, the same every time.
    spyOn(Math, "random").mockImplementation(() => (seed = (seed * 16807) % 2147483647) / 2147483647),
  ];
  running = true;
  try {
    moveTo(start);
    return await body(clock);
  } finally {
    running = false;
    for (const m of mocks) m.mockRestore();
    setSystemTime();
  }
}
