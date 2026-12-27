/** End-to-end: run the CLI against the simulated unit (--fake). */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function run(args: string[], home: string) {
  const r = Bun.spawnSync(["bun", CLI, ...args], { env: { ...process.env, SP404_AGENT_HOME: home, ANTHROPIC_API_KEY: "" }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("cli --fake", () => {
  const home = mkdtempSync(join(tmpdir(), "404-agent-"));

  test("status and show", () => {
    expect(run(["status", "--fake"], home).out).toContain('project 1 "DEMO BEAT" at 88 BPM');
    expect(run(["show", "--fake", "--pattern", "A1"], home).out).toContain("A2  SNARE CRACK  |.... x... .... x...|");
  });

  test("snapshot commits a readable project into the git store", () => {
    const r = run(["snapshot", "--fake", "--firmware", "doomos"], home);
    expect(r.code).toBe(0);
    const readme = readFileSync(join(home, "projects", "PROJECT_01", "README.md"), "utf8");
    expect(readme).toContain("| A1 | KICK DUSTY |");
    expect(readme).toContain("FAKE_DOOMOS_DATA.DAT");
    expect(existsSync(join(home, "projects", "PROJECT_01", "raw", "FAKE_DOOMOS_DATA.DAT"))).toBe(true);
    expect(existsSync(join(home, "projects", ".git"))).toBe(true);
  });

  test("auto firmware detection flags non-stock project data", () => {
    // The fake only has DOOM OS data when told it runs DOOM OS, so auto sees stock-looking data as unknown.
    expect(run(["doctor", "--fake"], home).out).toContain("firmware mode: unknown");
  });

  test("generate --euclid writes local files; device writes need opt-in and are refused under DOOM OS", () => {
    const ok = run(["generate", "--fake", "--euclid", "A1:4,A3:8", "--firmware", "stock"], home);
    expect(ok.code).toBe(0);
    expect(readdirSync(join(home, "patterns")).some((f) => f.endsWith(".mid"))).toBe(true);

    const noOptIn = run(["generate", "--fake", "--euclid", "A1:4", "--write", "A5", "--firmware", "stock"], home);
    expect(noOptIn.code).toBe(1);
    expect(noOptIn.err).toContain("--allow-writes");

    const doom = run(["generate", "--fake", "--euclid", "A1:4", "--write", "A5", "--allow-writes", "--firmware", "doomos"], home);
    expect(doom.code).toBe(1);
    expect(doom.err).toContain("DOOM OS");

    const written = run(["generate", "--fake", "--euclid", "A1:4", "--write", "A5", "--allow-writes", "--firmware", "stock"], home);
    expect(written.code).toBe(0);
    expect(written.out).toContain("Wrote pattern A5 to project 1");
  });

  test("coach demo produces tips, a session log and a capture; replay and review read it back", () => {
    const r = run(["coach", "--fake", "--fake-play", "--firmware", "doomos", "--duration", "9"], home);
    expect(r.code).toBe(0);
    expect(r.out).toContain("SHIFT + pad 1");
    expect(r.out).toContain("What you just played");
    const logs = readdirSync(join(home, "sessions"));
    expect(logs.length).toBe(1);
    const log = join(home, "sessions", logs[0]!);
    expect(run(["coach", "--replay", log], home).out).toContain("Replaying");
    const review = run(["review", log], home);
    expect(review.out).toMatch(/hits over .* min/);
  }, 30000);
});
