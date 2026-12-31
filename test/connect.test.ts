/** Connecting Claude Code, and taking one connection out again: the real commands, a real server, and a stand-in for `claude`. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { serve } from "../src/server/host";
import { open } from "./run";

setDefaultTimeout(60_000);
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const tmp = mkdtempSync(join(tmpdir(), "404-agent connect-")); // A space, as in many Windows home folders.
const server = await open(serve({ port: 0, hostname: "127.0.0.1", dir: join(tmp, "server"), version: "test", statsKey: "x" }));
afterAll(() => server.close());

/** Like Claude Code: it keeps servers by name, won't add a name it has, and repeats the key in what it prints. */
const STAND_IN = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = process.env.STAND_IN_FILE, [, op, ...args] = process.argv.slice(2);
const has = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const end = (code, text) => { (code ? console.error : console.log)(text); process.exit(code); };
if (process.env.STAND_IN_BROKEN) end(1, "bad settings file: " + args.join(" "));
const name = args.find((a) => a.startsWith("sp404"));
if (op === "add" && has[name]) end(1, "MCP server " + name + " already exists in user config");
if (op === "remove" && !has[name]) end(1, "No MCP server named " + name);
if (op === "add") has[name] = args; else delete has[name];
writeFileSync(file, JSON.stringify(has));
end(0, op + " " + args.join(" "));
`;

/** A computer with its own 404-agent and Claude Code. */
function computer(o: { claude: boolean } = { claude: true }) {
  const home = mkdtempSync(join(tmp, "pc-")), bin = mkdtempSync(join(tmp, "bin-")), file = join(home, "claude.json");
  if (o.claude) {
    writeFileSync(join(bin, "stand-in.mjs"), STAND_IN);
    if (process.platform === "win32") writeFileSync(join(bin, "claude.cmd"), `@"${process.execPath}" "%~dp0stand-in.mjs" %*\r\n`);
    else { writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${bin}/stand-in.mjs' "$@"\n`); chmodSync(join(bin, "claude"), 0o755); }
  }
  // Nothing else on the PATH, so a real Claude Code on this computer is never the one that's found.
  const { PATH: _p, Path: _q, ...rest } = process.env as Record<string, string>;
  const env = { ...rest, PATH: [bin, ...(o.claude || process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(delimiter), SP404_AGENT_HOME: home, SP404_SERVER: server.value.url, STAND_IN_FILE: file };
  // Not spawnSync: the server is in this process, and has to answer meanwhile.
  const cli = async (args: string[], more: Record<string, string> = {}) => {
    const p = Bun.spawn([process.execPath, CLI, ...args], { env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, all: out + err };
  };
  const servers = (): Record<string, string[]> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  return { cli, servers };
}

/** What Claude Code does with what it was given: does the server let it in? */
async function letsIn(args: string[]): Promise<boolean> {
  const url = args.find((a) => a.startsWith("http://"))!, header = args[args.indexOf("--header") + 1]!;
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: header.replace("Authorization: ", ""), "content-type": "application/json", accept: "application/json, text/event-stream", "x-404-agent-test": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } } }),
  });
  await r.text();
  return r.ok;
}

test("setup claude connects Claude Code by itself, never shows the key, and can be run again", async () => {
  const pc = computer();
  for (const _ of [1, 2]) {
    const r = await pc.cli(["setup", "claude", "--fake"]);
    expect(r.all).toContain("Connected Claude Code");
    expect(r.all).not.toContain("Bearer");
    expect(r.all).not.toMatch(/sp404_\w/);
    expect(r.code).toBe(0);
    expect(Object.keys(pc.servers())).toEqual(["sp404-sim"]);
    expect(await letsIn(pc.servers()["sp404-sim"]!)).toBe(true);
  }
});

test("with no server, Claude Code gets a command that starts 404-agent here", async () => {
  const pc = computer();
  expect((await pc.cli(["setup", "claude", "--local", "--fake", "--firmware", "doomos"])).code).toBe(0);
  const args = pc.servers()["sp404-sim"]!;
  expect(args.slice(args.indexOf("--") + 1)).toEqual([process.execPath, CLI, "mcp", "--local", "--fake", "--firmware", "doomos"]);
});

test("a line to run by hand when Claude Code isn't here, when it fails, or when asked, with a warning about the key", async () => {
  const without = computer({ claude: false }), pc = computer();
  await pc.cli(["setup", "claude", "--fake"]);
  const before = pc.servers();
  for (const r of [await without.cli(["setup", "claude", "--fake"]), await pc.cli(["setup", "claude", "--fake", "--print"]), await pc.cli(["setup", "claude", "--fake"], { STAND_IN_BROKEN: "1" })]) {
    expect(r.out).toMatch(/claude mcp add --transport http -s user sp404-sim \S+\/mcp --header "Authorization: Bearer sp404_\S+"/);
    expect(r.all).toContain("private key");
    expect(r.all).not.toContain("Connected Claude Code");
  }
  // What was there still is.
  expect(pc.servers()).toEqual(before);
});

test("one Claude Code can be disconnected while another with the same name keeps working", async () => {
  const pc = computer();
  const connect = async () => { await pc.cli(["setup", "claude", "--fake"]); return pc.servers()["sp404-sim"]!; };
  const ids = async () => [...(await pc.cli(["account"])).out.matchAll(/agent +Claude Code .* (\w+)$/gm)].map((m) => m[1]!);
  const first = await connect(), [firstId] = await ids(), second = await connect();
  expect(await ids()).toHaveLength(2);

  // The name fits both, so nothing is removed, and it says how to pick one.
  const unsure = await pc.cli(["account", "remove", "Claude Code"]);
  expect(unsure.code).toBe(1);
  for (const id of await ids()) expect(unsure.all).toContain(id);
  expect(await letsIn(first)).toBe(true);

  expect((await pc.cli(["account", "remove", firstId!])).out).toContain("Removed Claude Code");
  expect(await letsIn(first)).toBe(false);
  expect(await letsIn(second)).toBe(true);

  // With one left, the name is enough.
  expect((await pc.cli(["account", "remove", "claude code"])).code).toBe(0);
  expect(await letsIn(second)).toBe(false);
  expect((await pc.cli(["account", "remove", "claude code"])).all).toContain("nothing on this account");
});
