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
    } finally {
      await client.close();
    }
  }, 20000);
});
