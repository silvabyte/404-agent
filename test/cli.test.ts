/** End-to-end: run the CLI against the simulated unit (--fake), including the MCP server over real stdio. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function run(args: string[], home: string) {
  const r = Bun.spawnSync(["bun", CLI, ...args], { env: { ...process.env, SP404_AGENT_HOME: home }, stdout: "pipe", stderr: "pipe" });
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

  test("doctor reports the unit and how to connect Claude Code", () => {
    const r = run(["doctor", "--fake"], home);
    expect(r.out).toContain("firmware mode: unknown"); // auto can't prove stock
    expect(r.out).toContain("claude mcp add sp404 -- 404-agent mcp --fake --fake-play");
  });

  test("watch streams the simulated player's pad hits", () => {
    const r = run(["watch", "--fake", "--fake-play", "--duration", "2"], home);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/pad A[123] +(KICK DUSTY|SNARE CRACK|HAT CLOSED) +vel 100/);
  }, 15000);

  test("the old built-in agent commands point at MCP", () => {
    for (const c of ["coach", "generate", "review"]) {
      const r = run([c, "--fake"], home);
      expect(r.code).toBe(1);
      expect(r.err).toContain("404-agent mcp");
    }
  });

  test("mcp over stdio: an MCP client can connect, list tools and see live playing", async () => {
    const transport = new StdioClientTransport({
      command: "bun",
      args: [CLI, "mcp", "--fake", "--fake-play", "--firmware", "doomos"],
      env: { ...(process.env as Record<string, string>), SP404_AGENT_HOME: home },
      stderr: "pipe",
    });
    const client = new Client({ name: "cli-test", version: "0" });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain("events");
      const r = (await client.callTool({ name: "events", arguments: { waitMs: 5000, types: ["pad"] } })) as { content: Array<{ text: string }> };
      expect(r.content[0]!.text).toContain('"type":"pad"');
      // Full control with no flag: a change goes straight through and is versioned.
      const w = (await client.callTool({ name: "set_pad", arguments: { pad: "A1", settings: { level: 99 } } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(w.isError).toBeFalsy();
      expect(w.content[0]!.text).toContain('"change":"#1');
      const u = (await client.callTool({ name: "undo", arguments: {} })) as { content: Array<{ text: string }> };
      expect(u.content[0]!.text).toContain('"undone"');
    } finally {
      await client.close();
    }
    // The simulated unit's history lives apart from the real unit's, and the CLI reads it.
    expect(existsSync(join(home, "sim-history", ".git"))).toBe(true);
    expect(existsSync(join(home, "history"))).toBe(false);
    const ch = run(["changes", "--fake"], home);
    expect(ch.out).toContain("Undo stack (0");
    expect(ch.out).toContain("#1  set level on pad A1 in project 1");
  }, 20000);

  test("undo/redo from the CLI", () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-undo-"));
    expect(run(["undo", "--fake"], h).out).toContain("nothing to undo");
    expect(run(["redo", "2", "--fake"], h).out).toContain("nothing to redo");
    expect(run(["undo", "0", "--fake"], h).code).toBe(1);
  }, 15000);

  test("the write flags are gone", () => {
    const r = run(["mcp", "--fake", "--allow-writes"], home);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/allow-writes/);
  });
});
