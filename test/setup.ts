/** Loaded before every test file (bunfig.toml). Whatever a test starts says so to the server (src/link/mark.ts). A take can only be measured on a test's own clock. */
import { beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveSession } from "../src/live/session";
import { onOwnClock } from "./clock";
import { writeDown } from "./running";

process.env.SP404_AGENT_TEST = "1";
// The background link belongs to the person, not to a 404-agent folder, so a test that unlinked its own once took out theirs.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "404-agent-config-"));
// `404-agent setup claude` changes Claude Code's settings. Not the person's.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "404-agent-claude-"));

const take = LiveSession.prototype.take;
LiveSession.prototype.take = function (...args) {
  if (!onOwnClock()) throw new Error("this test measures a take in real time, so a busy machine can fail it. Run it on a clock of its own: onClock in test/clock.ts");
  return take.apply(this, args);
};

// Which test is running, for when it never ends (scripts/test.ts).
if (process.env.TESTS_RUNNING) beforeAll(writeDown(process.env.TESTS_RUNNING));
