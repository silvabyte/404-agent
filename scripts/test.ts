// Run the tests, and end the run if it hangs:
//   bun scripts/test.ts [--silent SECONDS] [what `bun test` takes]
//
// `bun test --timeout` can't do that by itself: its timer is in the program that's stuck. Bun before 1.4.3 can wait forever for
// a git that has long finished (oven-sh/bun#34069), and a macOS job once sat like that until somebody looked. So this watches
// from outside, says which test it was and what it was waiting for, and ends it.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Running } from "../test/running";

const args = process.argv.slice(2);
/** The slowest test says nothing for 35 seconds on a busy machine. */
let silent = 120;
if (args[0] === "--silent") silent = Number(args.splice(0, 2)[1]);
/** How long the program may take to end after its last test. */
const ENDING = Math.min(silent, 20);

const windows = process.platform === "win32";
const dir = mkdtempSync(join(tmpdir(), "404-agent-run-")), note = join(dir, "running.json");
const run = Bun.spawn([process.execPath, "test", "--timeout", "30000", ...args], {
  env: { ...process.env, SP404_AGENT_TEST: "1", TESTS_RUNNING: note, ...(process.stderr.isTTY ? { FORCE_COLOR: "1" } : {}) },
  stdin: "ignore", stdout: "pipe", stderr: "pipe",
});

/** The last sign of life: output, or a test that started. (Bun doesn't print each test that passes for an agent.) */
let heard = performance.now(), noted = 0, tail = "", finished = false;
async function pass(from: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) {
  const text = new TextDecoder();
  for await (const b of from) {
    heard = performance.now();
    to.write(b);
    tail = (tail + text.decode(b, { stream: true })).slice(-500);
    if (/^Ran \d+ tests? across/m.test(tail.replace(/\x1b\[[0-9;]*m/g, ""))) finished = true;
  }
}
const output = Promise.all([pass(run.stdout, process.stdout), pass(run.stderr, process.stderr)]);

/** What was running, as test/running.ts last wrote it down. A test that's over isn't taken out until the next one starts. */
function running(): string {
  try {
    const tests = JSON.parse(readFileSync(note, "utf8")) as Running;
    return [...new Set(tests.map((t) => t.file))].map((file) => `${tests.filter((t) => t.file === file).map((t) => `"${t.title}"`).join(", ")} in ${file}`).join(", ");
  } catch {
    return "the start, before any test";
  }
}

interface Process { pid: number; parent: number; line: string }
/** Every program the run started that's still there, itself first. */
async function family(): Promise<Process[]> {
  const list = windows
    ? ["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | % { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)\" }"]
    : ["ps", "-A", "-o", "pid=,ppid=,stat=,%cpu=,command="];
  const all = (await new Response(Bun.spawn(list, { stdout: "pipe", stderr: "ignore" }).stdout).text()).split("\n").flatMap((l): Process[] => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), line: m[3]!.slice(0, 200) }] : [];
  });
  const found = all.filter((p) => p.pid === run.pid);
  for (const p of found) found.push(...all.filter((c) => c.parent === p.pid && !found.includes(c)));
  return found;
}

const say = (what: string, more: string[] = []) => {
  console.error(["", `TEST RUN ${what}`, ...more].join("\n"));
  if (process.env.GITHUB_ACTIONS) console.error(`::error title=Test run hung or crashed::${what.replace(/\n/g, " ")}`);
};

/** Resolves if the run hangs, once it's ended. */
const hang = new Promise<"hung">((done) => {
  const look = setInterval(async () => {
    const at = statSync(note, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (at !== noted) { noted = at; heard = performance.now(); }
    const quiet = (performance.now() - heard) / 1000;
    if (quiet < (finished ? ENDING : silent)) return;
    clearInterval(look);
    const programs = await family().catch((): Process[] => []);
    say(finished ? `HUNG: every test finished, but the run didn't end within ${ENDING} s. The last test: ${running()}` : `HUNG: nothing for ${silent} s from ${running()}`, [
      "Still running, the test run first (a Z or <defunct> has finished, and the run missed it):",
      ...programs.map((p) => `  ${p.pid} ${p.line}`),
      `Bun ${Bun.version}. Killing them.`,
    ]);
    // The run first, so it can't start more.
    run.kill("SIGKILL");
    for (const p of programs) if (p.pid !== run.pid) try { process.kill(p.pid, "SIGKILL"); } catch {}
    done("hung");
  }, 500);
});

// Ctrl-C reaches the run by itself. A job that's cancelled may only reach this.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => run.kill("SIGTERM"));

const end = await Promise.race([run.exited, hang]);
// A program a test left behind can hold on to the output.
await Promise.race([output, Bun.sleep(2000)]);
if (end !== "hung" && run.signalCode && !["SIGINT", "SIGTERM"].includes(String(run.signalCode))) say(`CRASHED (${run.signalCode}) in ${running()}. Bun ${Bun.version}`);
rmSync(dir, { recursive: true, force: true });
process.exit(end === "hung" ? 1 : end);
