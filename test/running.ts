/**
 * Writes down which tests are running, for scripts/test.ts. `bun test` only names a test when it's over, so one that hangs
 * or takes the whole run down never gets named. Written before each test starts, because after that nothing may run.
 */
import * as bun from "bun:test";
import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { relative } from "node:path";

/** What's written down: the tests that are running, the last one to start at the end. */
export type Running = Array<{ title: string; file: string }>;

type Fn = (...args: unknown[]) => unknown;

export function writeDown(to: string) {
  const tests: Running = [];
  /** The test file that's being read. Its tests are made then, and run later. */
  const reading = () => {
    const path = new Error().stack?.match(/(?:at |\()([^()\n]+\.test\.tsx?):\d/)?.[1];
    return path ? relative(process.cwd(), path).replaceAll("\\", "/") : "";
  };
  /** A test's function, writing down when it starts and ends. */
  const noted = (title: string, body: Fn): Fn => {
    const me = { title, file: reading() };
    const f: Fn = function (this: unknown, ...args) {
      tests.push(me);
      writeFileSync(to, JSON.stringify(tests));
      const over = () => { tests.splice(tests.indexOf(me), 1); };
      let r: unknown, threw = true;
      // Not caught and thrown again: bun would show this line as the one that failed.
      try { r = Reflect.apply(body, this, args); threw = false; } finally { if (threw || !(r instanceof Promise)) over(); }
      if (r instanceof Promise) void r.then(over, over);
      return r;
    };
    // bun looks at how many arguments it takes.
    return Object.defineProperty(f, "length", { value: body.length });
  };
  const real = new WeakMap<object, Fn>();
  /** `test`, and what comes from it: test.concurrent, test.each(...) and so on. */
  const wrap = (f: Fn): Fn => {
    const w = new Proxy(f, {
      apply(f, self, args) {
        const [title, ...rest] = args, i = args.findIndex((a) => typeof a === "function");
        if (typeof title === "string" && i > 0) args = [title, ...rest.map((a, k) => (k === i - 1 ? noted(title, a as Fn) : a))];
        const r = Reflect.apply(f, real.get(self as object) ?? self, args);
        return typeof r === "function" ? wrap(r as Fn) : r;
      },
      get(f, key) {
        const v = Reflect.get(f, key, f);
        return typeof v === "function" && !(key in Function.prototype) ? wrap(v as Fn) : v;
      },
    });
    real.set(w, f);
    return w;
  };
  const test = wrap(bun.test as unknown as Fn);
  mock.module("bun:test", () => ({ ...bun, test, it: test }));
}
