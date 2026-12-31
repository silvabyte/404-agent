/** End-to-end: run the CLI against the simulated unit (--fake), including the MCP server over real stdio. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { until } from "./wait";

// Each test starts several processes, which takes seconds on a busy machine.
setDefaultTimeout(30_000);

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function run(args: string[], home: string, stdin?: string, preload: string[] = []) {
  const r = Bun.spawnSync(["bun", ...preload.flatMap((p) => ["--preload", p]), CLI, ...args], { env: { ...process.env, SP404_AGENT_HOME: home }, stdout: "pipe", stderr: "pipe", ...(stdin !== undefined ? { stdin: Buffer.from(stdin) } : {}) });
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

  test("tools lists what an agent gets; tools NAME shows its inputs", () => {
    const r = run(["tools", "--fake"], home);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/set_effect\s+Control an effect/);
    expect(r.out).toMatch(/chop_pad\s+Chop a pad's sample/);
    const one = run(["tools", "chop_pad", "--fake"], home);
    expect(one.out).toContain('"slices"');
    expect(run(["tools", "nope", "--fake"], home).err).toContain('no tool "nope"');
  });

  test("call runs one tool, from an argument or stdin, and its changes persist", () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-call-"));
    const st = run(["call", "status", "--fake"], h);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.out).project.name).toBe("DEMO BEAT");
    const set = run(["call", "set_pad", "-", "--fake"], h, JSON.stringify({ pad: "A1", settings: { level: 77 } }));
    expect(set.code).toBe(0);
    expect(JSON.parse(set.out).settings.level).toBe(77);
    expect(run(["changes", "--fake"], h).out).toContain("set level on pad A1 in project 1");
    expect(run(["undo", "--fake"], h).out).toContain("undid #1");
    const bad = run(["call", "read_pad", '{"pad":"Z9"}', "--fake"], h);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('bad pad label "Z9"');
    expect(run(["call", "status", "{nope", "--fake"], h).err).toContain("must be JSON");
    expect(JSON.parse(run(["call", "list_effects", '{"target":"input"}', "--json", "--fake"], h).out).content[0].text).toContain("2 Vocoder");
  });

  test("call play_pattern plays to the end before exiting", () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-play-"));
    // One bar at 240 BPM, played on its first and last step, after one bar of count-in.
    const r = run(["call", "play_pattern", JSON.stringify({ notes: [{ step: 0, pad: "A1" }, { step: 15, pad: "A2" }], bars: 1, bpm: 240, loops: 1, clickPad: "A4" }), "--fake"], h, undefined, [join(import.meta.dir, "host-pads.ts")]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.split("\n")[0]!)).toMatchObject({ seconds: 2, countInSeconds: 1 });
    expect(r.err).toContain("played: 3 3 3 3 0 1\n");
    const j = run(["call", "play_pattern", JSON.stringify({ notes: [{ step: 0, pad: "A1" }], bars: 1, bpm: 240, loops: 1 }), "--fake", "--json"], h);
    expect(JSON.parse(j.out).content[0].text).toContain('"seconds":1');
  });

  test("--fake keeps the simulated unit between runs, so undo across calls is exact", () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-sim-"));
    const level = () => JSON.parse(run(["call", "read_pad", '{"pad":"A1"}', "--fake"], h).out).level;
    run(["call", "set_pad", '{"pad":"A1","settings":{"level":50}}', "--fake"], h);
    run(["call", "set_pad", '{"pad":"A1","settings":{"level":60}}', "--fake"], h);
    expect(level()).toBe(60);
    const u = run(["undo", "--fake"], h);
    expect(u.out).toContain("undid #2");
    expect(u.out).not.toContain("note:");
    expect(level()).toBe(50);
    expect(run(["sim-reset"], h).code).toBe(0);
    expect(level()).toBe(127);
    expect(run(["changes", "--fake"], h).out).toContain("Undo stack (0");
  });

  test("setup --local prints the config for Claude Code, OpenCode or any MCP client", () => {
    const claude = run(["setup", "claude", "--local", "--print", "--firmware", "doomos"], home).out;
    expect(claude).toMatch(/claude mcp add -s user sp404 -- .*cli\.ts'? mcp --local --firmware doomos/);
    const oc = run(["setup", "opencode", "--local", "--fake", "--fake-play"], home).out;
    const cfg = JSON.parse(oc.slice(oc.indexOf("{"), oc.lastIndexOf("}") + 1));
    expect(cfg.mcp["sp404-sim"]).toMatchObject({ type: "local", enabled: true });
    expect(cfg.mcp["sp404-sim"].command.slice(1)).toEqual([CLI, "mcp", "--local", "--fake", "--fake-play"]);
    expect(oc).toContain("/sp404-sim:produce");
    const json = JSON.parse(run(["setup", "json", "--local", "--name", "my404"], home).out);
    expect(json.mcpServers.my404.args).toEqual([CLI, "mcp", "--local"]);
    expect(run(["setup", "vim"], home).code).toBe(1);
  });

  test("doctor reports the unit and how to connect an agent", () => {
    const r = run(["doctor", "--fake"], home);
    expect(r.out).toContain("firmware mode: unknown"); // auto can't prove stock
    expect(r.out).toContain("404-agent setup claude --fake --fake-play (or setup opencode)");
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
      expect(r.content[0]!.text).toMatch(/\d\.\d\d A[123] 100/);
      // Full control with no flag: a change goes straight through and is versioned.
      const w = (await client.callTool({ name: "set_pad", arguments: { pad: "A1", settings: { level: 99 } } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(w.isError).toBeFalsy();
      expect(w.content[0]!.text).toContain('"change":"#1');
      const u = (await client.callTool({ name: "undo", arguments: {} })) as { content: Array<{ text: string }> };
      expect(u.content[0]!.text).toContain('"undone"');
    } finally {
      await client.close();
    }
    // The simulated unit's history lives apart from the real unit's (one per firmware mode), and the CLI reads it.
    expect(existsSync(join(home, "sim-history-doomos", ".git"))).toBe(true);
    expect(existsSync(join(home, "sim-unit-doomos", "unit.json"))).toBe(true);
    expect(existsSync(join(home, "history"))).toBe(false);
    const ch = run(["changes", "--fake", "--firmware", "doomos"], home);
    expect(ch.out).toContain("Undo stack (0");
    expect(ch.out).toContain("#1  set level on pad A1 in project 1");
  }, 20000);

  test("a running MCP server and a call in another process share one simulated unit", async () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-share-"));
    const transport = new StdioClientTransport({ command: "bun", args: [CLI, "mcp", "--fake"], env: { ...(process.env as Record<string, string>), SP404_AGENT_HOME: h }, stderr: "pipe" });
    const client = new Client({ name: "cli-test", version: "0" });
    await client.connect(transport);
    const tool = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text);
    try {
      await tool("set_pad", { pad: "A1", settings: { level: 40 } });
      // Another process changes a different pad; the server sees it and keeps it.
      expect(run(["call", "set_pad", '{"pad":"A2","settings":{"level":41}}', "--fake"], h).code).toBe(0);
      expect((await tool("read_pad", { pad: "A2" })).level).toBe(41);
      await tool("set_pad", { pad: "A3", settings: { level: 42 } });
    } finally {
      await client.close();
    }
    const level = (pad: string) => JSON.parse(run(["call", "read_pad", JSON.stringify({ pad }), "--fake"], h).out).level;
    expect([level("A1"), level("A2"), level("A3")]).toEqual([40, 41, 42]);
    // A call that changes nothing doesn't re-save the simulated unit.
    const saved = () => statSync(join(h, "sim-unit", "unit.json")).mtimeMs;
    const before = saved();
    run(["call", "status", "--fake"], h);
    expect(saved()).toBe(before);
    // Undo across both processes walks back in order.
    expect(run(["undo", "--fake"], h).out).toContain("undid #3");
    expect(level("A3")).not.toBe(42);
    expect(level("A2")).toBe(41);
  }, 30000);

  test("undo/redo from the CLI", () => {
    const h = mkdtempSync(join(tmpdir(), "404-agent-undo-"));
    expect(run(["undo", "--fake"], h).out).toContain("nothing to undo");
    expect(run(["redo", "2", "--fake"], h).out).toContain("nothing to redo");
    expect(run(["undo", "0", "--fake"], h).code).toBe(1);
  }, 15000);

  // Windows has no scripts that can stand in for git, and no signals to send.
  test.skipIf(process.platform === "win32")("Ctrl-C while a change is being recorded: it's still on the undo stack", async () => {
    // A terminal sends Ctrl-C to every program in it, git too. This git is slow, so there's time to press it.
    const home = mkdtempSync(join(tmpdir(), "404-agent-")), bin = mkdtempSync(join(tmpdir(), "404-agent-bin-")), recording = join(home, "recording");
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"404-agent change #"*) touch "${recording}"; sleep 1;; esac\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
    const p = Bun.spawn(["bun", CLI, "call", "set_pad", '{"pad":"A1","settings":{"level":50}}', "--fake"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SP404_AGENT_HOME: home }, stdout: "ignore", stderr: "ignore", detached: true });
    await until(() => existsSync(recording), () => "git to record the change");
    process.kill(-p.pid, "SIGINT");
    expect(await p.exited).toBe(130);
    expect(run(["call", "read_pad", '{"pad":"A1"}', "--fake"], home).out).toContain('"level":50');
    expect(run(["undo", "--fake"], home).out).toContain("undid #1: set level on pad A1");
    expect(run(["call", "read_pad", '{"pad":"A1"}', "--fake"], home).out).toContain('"level":127');
  }, 20000);

  test.if(process.platform === "linux")("unlinking a simulated 404 leaves the real one's background link alone", () => {
    // Another folder for the account doesn't make it another service: there's one for each person.
    const units = mkdtempSync(join(tmpdir(), "404-agent-units-")), unit = join(units, "systemd", "user", "404-agent.service");
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, "[Service]\nExecStart=/bin/true\n");
    // Should this ever fail, it mustn't stop the real one of whoever runs it.
    const bin = join(units, "bin"), calls = join(units, "calls");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["bun", CLI, "unlink", "--fake"], { env: { ...process.env, SP404_AGENT_HOME: home, XDG_CONFIG_HOME: units, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(existsSync(unit)).toBe(true);
    expect(existsSync(calls)).toBe(false);
  });

  test("the write flags are gone", () => {
    const r = run(["mcp", "--fake", "--allow-writes"], home);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/allow-writes/);
  });
});
