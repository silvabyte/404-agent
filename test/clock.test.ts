/** The tests' own clock, and what keeps tests off the real one. */
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LiveSession } from "../src/live/session";
import { onClock } from "./clock";
import { run } from "./run";

const REAL_TIME = /\bBun\.(sleep|sleepSync|nanoseconds)\b|\bset(Timeout|Interval|Immediate|SystemTime)\b|\bDate\.now\b|\bnew Date\(\)|\bperformance\b|\bhrtime\b|\btimers\b|\bEffect\.(sleep|delay|timeout\w*)\b|\bAbortSignal\.timeout\b/;
/** The clock itself, the one place that waits in real time, and the far end of the pretend cable (a worker). */
const MAY = ["clock.ts", "wait.ts", "plugged-worker.ts", "usb-child.ts", "clock.test.ts"];
/** Tests on real ports, which have to give the other end a moment. */
const MAY_PAUSE = ["port.test.ts", "usb.test.ts", "unplug.test.ts", "wait.ts", "clock.test.ts"];

test("no test sleeps, sets timers or reads the time on the real clock", () => {
  const found: string[] = [];
  for (const file of readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    readFileSync(join(import.meta.dir, file), "utf8").split("\n").forEach((line, i) => {
      if ((!MAY.includes(file) && REAL_TIME.test(line)) || (!MAY_PAUSE.includes(file) && /\bpause\b/.test(line))) found.push(`test/${file}:${i + 1}: ${line.trim()}`);
    });
  }
  // Use onClock (clock.ts) where time matters, and until (wait.ts) to wait for another process or a port.
  expect(found).toEqual([]);
});

test("a take can't be measured in real time", async () => {
  const session = new LiveSession({ fake: true, firmware: "stock", midiMap: { mode: "A" }, patternsDir: () => "/nonexistent", historyDir: () => "/nonexistent" });
  expect(() => session.analyze(5)).toThrow("onClock");
  await onClock(async () => { expect(session.analyze(5).hits).toBe(0); });
});

test("timers fire exactly when they're due, after everything the one before set off", () => onClock(async (clock) => {
  const start = clock.now(), seen: Array<[string, number]> = [];
  const note = (what: string) => Effect.sync(() => { seen.push([what, Date.now() - start]); });
  clock.in(100, () => seen.push(["hit", Date.now() - start]));
  const long = run(Effect.sleep(250).pipe(Effect.andThen(note("slept")), Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.sleep(50)), Effect.andThen(note("again"))));
  const every = setInterval(() => seen.push(["tick", performance.now()]), 120);
  await clock.until(long);
  clearInterval(every);
  expect(seen).toEqual([["hit", 100], ["tick", 120], ["tick", 240], ["slept", 250], ["again", 300]]);
  expect(clock.now() - start).toBe(300);
  await clock.pass(1000);
  expect(seen.length).toBe(5);
  await expect(clock.until(new Promise(() => {}))).rejects.toThrow("nothing left");
}));
