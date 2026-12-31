/** Only Linux needs this. Letting the user open the 404, with one password and no new login. */
import { expect, test as anywhere } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessScript, hasAccess, udevRules } from "../src/device/access";

const dir = mkdtempSync(join(tmpdir(), "404-agent-access-"));
const test = anywhere.skipIf(process.platform !== "linux");
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
/** A program on the PATH that writes down how it was called. */
function stub(name: string): { path: string; calls: () => string[] } {
  const bin = mkdtempSync(join(dir, "bin-")), calls = join(bin, "calls");
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
  return { path: `${bin}:${process.env.PATH}`, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
}

test("root's script puts the rule in place and applies it to a 404 that's already plugged in", () => {
  const file = join(dir, "70-sp404mkii.rules"), udevadm = stub("udevadm");
  expect(hasAccess(1000, [], file)).toBe(false);
  const r = Bun.spawnSync(["sh"], { stdin: Buffer.from(accessScript(1000, ["/dev/ttyACM0", "/dev/snd/midiC2D0"], file)), env: { PATH: udevadm.path }, stderr: "pipe" });
  expect(r.stderr.toString()).toBe("");
  expect(r.exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(udevRules(1000));
  // Without the trigger, it would only count from the next time the 404 is plugged in.
  expect(udevadm.calls()).toEqual(["control --reload", "trigger --action=change --settle /dev/ttyACM0 /dev/snd/midiC2D0"]);
  expect(hasAccess(1000, [], file)).toBe(true);
  // A rule for somebody else doesn't help, and nor does a rule if the port still won't open.
  expect(hasAccess(1001, [], file)).toBe(false);
  expect(hasAccess(1000, [join(dir, "no-such-port")], file)).toBe(false);
});

test("run with sudo, it answers for the person and not for root, who can open anything", () => {
  const port = join(dir, "ttyACM9"), file = join(dir, "70-none.rules"), me = process.getuid!();
  writeFileSync(port, "");
  // The port is this user's: fine for them, and no help to anyone else, whoever asks.
  expect(hasAccess(me, [port], file, 0)).toBe(true);
  expect(hasAccess(me + 1, [port], file, 0)).toBe(false);
});

const canVerify = Bun.which("udevadm") && Bun.spawnSync(["udevadm", "verify", "--help"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
anywhere.skipIf(process.platform !== "linux" || !canVerify)("udev accepts the rules without a warning", () => {
  const file = join(dir, "70-check.rules");
  writeFileSync(file, udevRules(1000));
  const r = Bun.spawnSync(["udevadm", "verify", file], { stdout: "pipe", stderr: "pipe" });
  expect(r.stderr.toString() + r.stdout.toString()).not.toContain("70-check.rules:");
  expect(r.exitCode).toBe(0);
});

test("setup run by an agent or a script never asks for a password", () => {
  const sudo = stub("sudo");
  const r = Bun.spawnSync(["bun", CLI, "setup", "json", "--local"], { env: { ...process.env, PATH: sudo.path, SP404_AGENT_HOME: join(dir, "home") }, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  expect(sudo.calls()).toEqual([]);
  expect(JSON.parse(r.stdout.toString()).mcpServers.sp404.args).toContain("--local");
});
