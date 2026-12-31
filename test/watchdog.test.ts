/** A test run that hangs or dies ends by itself and says which test it was (scripts/test.ts). */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./wait";

setDefaultTimeout(60_000);

async function runOf(...tests: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "404-agent-watchdog-")), "some.test.ts");
  writeFileSync(file, ['import { test } from "bun:test";', ...tests].join("\n"));
  const p = Bun.spawn([process.execPath, "scripts/test.ts", "--silent", "5", file], { cwd: join(import.meta.dir, ".."), env: { ...process.env, GITHUB_ACTIONS: "" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { text: out + err, code };
}
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

test.concurrent("a test stuck on another program: it says which test and which program, and ends both", async () => {
  const { text, code } = await runOf(
    'test("fine", () => {});',
    'test("asks git", () => { Bun.spawnSync([process.execPath, "-e", "Bun.serve({ port: 0, fetch: () => new Response() }) // the stuck one"], { timeout: 0 }); });',
  );
  expect(text).toMatch(/HUNG: nothing for 5 s from "asks git" in \S*some\.test\.ts/);
  expect(text).not.toContain('"fine"');
  const [, pid] = text.match(/^ +(\d+) .*the stuck one/m)!;
  await until(() => gone(Number(pid)), () => `${pid} to end`);
  expect(code).toBe(1);
});

test.concurrent("a run that doesn't end after its last test is ended too", async () => {
  const { text, code } = await runOf('test("last", () => { console.log("\\nRan 1 test across 1 file."); while (true); });');
  expect(text).toMatch(/HUNG: every test finished, but the run didn't end .*"last"/);
  expect(code).toBe(1);
});

test.concurrent("a run that's taken down says by which test", async () => {
  const { text, code } = await runOf('test.each([1])("dies", async () => { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); });');
  if (process.platform !== "win32") expect(text).toMatch(/CRASHED \(SIGKILL\) in "dies" in \S*some\.test\.ts/); // Windows has no signals
  expect(code).not.toBe(0);
});

test.concurrent("otherwise it passes on what the tests say, and how they went", async () => {
  const [good, bad] = await Promise.all([runOf('test("fine", () => {});'), runOf('test("wrong", () => { throw new Error("oh no"); });')]);
  expect([good.code, good.text.includes("1 pass")]).toEqual([0, true]);
  expect([bad.code, bad.text.includes("oh no"), bad.text.includes("TEST RUN")]).toEqual([1, true, false]);
});
