/** The 404 moves between computers. Each computer here is a home folder, and runs the real commands as programs of their own. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Account } from "../src/server/account";
import type { Report } from "../src/server/directory";
import { serve } from "../src/server/host";
import type { FromComputer } from "../src/server/protocol";
import type { LinkSocket } from "../src/server/store";
import { onClock } from "./clock";
import { PluggedUnit } from "./plugged";
import { open, run } from "./run";
import { until } from "./wait";

setDefaultTimeout(60_000);
const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const tmp = mkdtempSync(join(tmpdir(), "404-agent-follow-"));
const cleanup: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanup.reverse()) await c(); });

/** A server that can go away and come back at the same address, like a network that isn't up yet. */
async function network() {
  const dir = mkdtempSync(join(tmp, "server-"));
  let port = 0, stop: (() => Promise<void>) | null = null;
  const down = async () => { await stop?.(); stop = null; };
  const up = async () => {
    const s = await open(serve({ port, hostname: "127.0.0.1", dir, version: "test", statsKey: "x" }));
    port = Number(new URL(s.value.url).port);
    stop = s.close;
  };
  await up();
  cleanup.push(down);
  return { up, down, url: `http://127.0.0.1:${port}` };
}

function computer(server: string, more: Record<string, string> = {}) {
  const env = { ...(process.env as Record<string, string>), SP404_AGENT_HOME: mkdtempSync(join(tmp, "pc-")), SP404_SERVER: server, ...more };
  const cli = async (...args: string[]) => {
    const p = Bun.spawn(["bun", CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  return {
    cli,
    /** The background service, with a 404 plugged in. */
    link(...unit: string[]) {
      const p = Bun.spawn(["bun", CLI, "link", "--foreground", ...(unit.length ? unit : ["--fake"])], { env, stdout: "ignore", stderr: "pipe" });
      let log = "";
      void (async () => { for await (const b of p.stderr) log += new TextDecoder().decode(b); })();
      const stop = async () => { p.kill(); await p.exited; };
      cleanup.push(stop);
      return { stop, says: (text: string) => until(() => log.includes(text), () => `"${text}", got: ${log}`), running: () => p.exitCode === null };
    },
    /** An agent that starts `404-agent mcp` itself, with no 404 on this computer. */
    async agent(name = "left-open", more: Record<string, string> = {}) {
      const client = new Client({ name, version: "1" });
      await client.connect(new StdioClientTransport({ command: "bun", args: [CLI, "mcp"], env: { ...env, ...more }, stderr: "ignore" }));
      cleanup.push(() => client.close());
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
        return { first: r.content[0]!.text, text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
      };
      return { client, call };
    },
  };
}

test("an agent left open at home plays the 404 on the road, and again once it's back home", async () => {
  const net = await network(), home = computer(net.url), laptop = computer(net.url);
  // The laptop was set up first, with an account of its own. One code puts the two together.
  expect((await laptop.cli("link", "--fake")).out).toContain("Made your account");
  const code = (await laptop.cli("account", "code")).out.split("\n")[0]!;
  expect((await home.cli("link", code, "--fake")).out).toContain("Linked");
  const onTheRoad = laptop.link();
  await onTheRoad.says("linked to");

  const agent = await home.agent();
  expect((await agent.client.listTools()).tools.length).toBeGreaterThan(35);
  expect(JSON.parse((await agent.call("status")).first).project.name).toBe("DEMO BEAT");
  expect((await agent.call("set_pad", { pad: "A1", settings: { level: 40 } })).isError).toBe(false);

  // Back home. Nothing is restarted or set up again, and the agent hears that it's on another computer.
  const atHome = home.link();
  await atHome.says("linked to");
  await onTheRoad.stop();
  const moved = await agent.call("read_pad", { pad: "A1" });
  expect(JSON.parse(moved.first).level).toBe(127); // The other simulated 404: this one wasn't changed.
  expect(moved.text).toContain("now plugged into another computer");
  expect((await agent.call("status")).text).not.toContain("now plugged into another computer");

  // Unlinked, an agent started here is back to this computer's own USB.
  await atHome.stop();
  await home.cli("unlink", "--fake");
  expect((await (await home.agent()).call("read_pad", { pad: "A1" })).text).not.toContain("offline");
});

test("setup is enough for agents that start 404-agent themselves, and what it prints is still only the config", async () => {
  const net = await network(), home = computer(net.url), laptop = computer(net.url);
  const { out } = await home.cli("setup", "json", "--fake");
  expect(JSON.parse(out).mcpServers["sp404-sim"].url).toBe(`${net.url}/mcp`);
  await laptop.cli("link", (await home.cli("account", "code")).out.split("\n")[0]!, "--fake");
  await laptop.link().says("linked to");
  expect(JSON.parse((await (await home.agent()).call("status")).first).project.name).toBe("DEMO BEAT");
});

test("the link watches the port it was given: agents hear when that 404 is there, and when it isn't", async () => {
  const net = await network(), pc = computer(net.url), unit = new PluggedUnit(mkdtempSync(join(tmp, "dev-")));
  cleanup.push(() => unit.end());
  await pc.cli("link", "--fake");
  await unit.plug();
  const link = pc.link("--port", unit.serial, "--midi", unit.midi, "--firmware", "stock");
  await link.says("linked to");
  const shows = async (text: string) => { let out = ""; await until(async () => (out = (await pc.cli("account")).out).includes(text), () => `"${text}", got: ${out}`); };
  await shows("linked, 404 plugged in");
  expect(JSON.parse((await (await pc.agent()).call("status")).first).project.number).toBe(1);
  // On Windows the stand-in is a named pipe, and a pipe always counts as there (pathThere). A real 404 is a COM port, which is looked up.
  if (process.platform !== "win32") {
    await unit.unplug();
    await shows("linked, no 404 plugged in");
  }
  // A link installed by an older version has the firmware in its command only. It's kept from now on.
  expect(JSON.parse((await pc.cli("config")).out).firmware).toBe("stock");
});

// With a stand-in for systemd, as the real service belongs to whoever runs this.
test.if(process.platform === "linux")("the 404's firmware is said once: it survives linking again, and goes along to the next computer", async () => {
  const net = await network(), bin = mkdtempSync(join(tmp, "bin-"));
  writeFileSync(join(bin, "systemctl"), '#!/bin/sh\n[ "$2" != is-system-running ] || echo running\n', { mode: 0o755 });
  const linux = () => {
    const units = mkdtempSync(join(tmp, "units-")), pc = computer(net.url, { XDG_CONFIG_HOME: units, PATH: `${bin}:${process.env.PATH}` });
    /** What the background link goes by: its command first, then the settings. */
    const firmware = async () => /"--firmware" "(\w+)"/.exec(readFileSync(join(units, "systemd/user/404-agent.service"), "utf8"))?.[1] ?? JSON.parse((await pc.cli("config")).out).firmware;
    return { ...pc, firmware };
  };
  const laptop = linux(), home = linux();
  await laptop.cli("setup", "json", "--firmware", "doomos");
  expect(await laptop.firmware()).toBe("doomos");
  await laptop.cli("link");
  expect(await laptop.firmware()).toBe("doomos");

  await laptop.link("--fake", "--firmware", "doomos").says("linked to");
  const joined = await home.cli("link", (await laptop.cli("account", "code")).out.split("\n")[0]!);
  expect(joined.err).toContain("Firmware set to doomos");
  expect(await home.firmware()).toBe("doomos");
  // The person's own word wins, there and when they join again.
  await home.cli("config", "set", "firmware", "stock");
  await home.cli("link", (await laptop.cli("account", "code")).out.split("\n")[0]!);
  expect(await home.firmware()).toBe("stock");
  // A simulated 404 says nothing about the real one.
  await home.cli("link", "--fake", "--firmware", "doomos");
  expect(await home.firmware()).toBe("stock");
});

test("a session through the server is recorded on the computer with the 404: what was asked, how it was taken, and what went to the unit", async () => {
  const net = await network(), pc = computer(net.url);
  await pc.cli("link", "--fake");
  const linked = pc.link();
  await linked.says("linked to");
  const agent = await pc.agent();
  // The agent means bank C, but says it where write_pattern doesn't look. That used to leave no trace.
  const grid = "C1 |x... x... x... x...|\nC2 |.... x... .... x...|";
  const wrote = await agent.call("write_pattern", { slot: "B1", bank: "C", grid });
  expect(wrote.isError).toBe(false);
  // Refused before any tool sees it.
  expect((await agent.call("write_pattern", { slot: 17, grid })).isError).toBe(true);
  // A script on the same 404, while the link runs.
  expect((await pc.cli("undo", "--fake")).out).toContain("undid #1");

  const { out } = await pc.cli("sessions", "show", "--fake");
  const inOrder = ['"slot":"B1","bank":"C"', "C2 |.... x... .... x...|", "ignored  bank", "change   write pattern B1 in project 1", "PTN00017.BIN (pattern B1) to write", wrote.first, '"slot":17', "error", "undo", "delete ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00017.BIN (pattern B1)"];
  let at = 0;
  for (const text of inOrder) { const found = out.indexOf(text, at); expect({ text, found: found >= 0, out: found >= 0 || out }).toEqual({ text, found: true, out: true }); at = found; }
  // One session, whichever program took part.
  const list = (await pc.cli("sessions", "--fake")).out;
  expect(list).toContain("3 calls, 2 changes, 1 error");
  // With --wire, also what the unit answered.
  expect((await pc.cli("sessions", "show", "--wire", "--fake")).out).toMatch(/from 404 .*project 1, bank A, pad 1/);

  // Turned off, and the link that's running listens.
  await pc.cli("config", "set", "sessions", "off");
  expect((await agent.call("read_pad", { pad: "A3" })).isError).toBe(false);
  const off = await pc.cli("sessions", "--fake");
  expect(off.out).toContain("3 calls");
  expect(off.out).toContain("Recording is off");
});

test("a script that says it's a test isn't counted, though it shares the person's computer, account and key", async () => {
  const net = await network(), pc = computer(net.url);
  await pc.cli("link", "--fake");
  await pc.link().says("linked to");
  const stats = async () => JSON.parse((await pc.cli("stats", "--json", "--key", "x")).out) as Report;
  const script = await pc.agent("research", { SP404_AGENT_TEST: "1" });
  expect(JSON.parse((await script.call("status")).first).project.name).toBe("DEMO BEAT");
  expect(await stats()).toMatchObject({ totals: { accounts: 0, calls: 0 }, clients: [], tools: [] });

  // The two take turns: neither goes under the other's name.
  const person = await pc.agent("claude-code", { SP404_AGENT_TEST: "" });
  expect((await person.call("status")).isError).toBe(false);
  const again = await pc.agent("research", { SP404_AGENT_TEST: "1" });
  for (const a of [script, again, person]) expect((await a.call("read_pad", { pad: "A1" })).isError).toBe(false);
  expect(await stats()).toMatchObject({
    totals: { accounts: 1, used: 1, active7: 1, calls: 2 },
    clients: [{ client: "claude-code", accounts: 1, connects: 1, calls: 2 }],
  });
});

test("started before the network is up, the link and an agent wait for it instead of failing", async () => {
  const net = await network(), known = computer(net.url), fresh = computer(net.url);
  await known.cli("link", "--fake");
  await net.down();
  const links = [known.link(), fresh.link()];
  await links[0]!.says("trying again");
  await links[1]!.says("trying again");
  const agent = await known.agent();
  const early = await agent.call("status");
  expect(early.isError).toBe(true);
  expect(early.text).toContain("Can't reach the 404 through");
  await net.up();
  for (const l of links) { await l.says("linked to"); expect(l.running()).toBe(true); }
  expect(JSON.parse((await agent.call("status")).first).project.name).toBe("DEMO BEAT");
});

test("a computer that was taken off its account stops, and doesn't make itself a new one", async () => {
  const net = await network(), a = computer(net.url), b = computer(net.url);
  await a.cli("link", "--fake");
  await b.cli("link", (await a.cli("account", "code")).out.split("\n")[0]!, "--fake");
  // Both have this computer's name, so it goes by the ID.
  const id = /computer .* offline \(this one\) +(\w+)/.exec((await b.cli("account")).out)![1]!;
  expect((await b.cli("account", "remove", id)).code).toBe(0);
  const link = b.link();
  await link.says("no longer on the account");
  await until(() => !link.running());
  expect((await b.cli("account")).err).toContain("no longer works");
});

describe("which computer has the 404", () => {
  /** An account with computers that say what they like. */
  function account(now: () => number) {
    const db = new Database(":memory:"), sockets: LinkSocket[] = [];
    const account = new Account({ all: (q, ...p) => db.query(q).all(...p) as never[] }, () => sockets);
    account.create("a");
    const link = (name: string) => {
      const s: LinkSocket = { state: { keyId: name, name, version: "", unit: { connected: false, firmware: "unknown" }, since: now() }, send() {}, close() {} };
      sockets.push(s);
      const say = (type: "hello" | "unit", connected: boolean) => account.message(s, JSON.stringify({ type, protocol: 1, version: "1", unit: { connected, firmware: "stock" } } as FromComputer));
      say("hello", false);
      return { plug: () => say("unit", true), unplug: () => say("unit", false), again: () => say("unit", true) };
    };
    return { link, has: () => account.computer()?.state.name, account, sockets };
  }

  test("a call to a connection that went dead ends when the computer connects again, not ten minutes later", () => onClock(async (clock) => {
    const { link, account: acct, sockets } = account(clock.now);
    link("home").plug();
    const old = sockets[0]!, sent: string[] = [];
    old.send = (m) => { sent.push(m); };
    const call = run(acct.call("status", {})).then(() => "answered", (e) => String(e.message ?? e));
    await clock.pass(1);
    acct.message(old, JSON.stringify({ type: "ack", id: JSON.parse(sent[0]!).id }));
    // The same computer, back on a new connection. The old one never says it closed.
    await clock.pass(1000);
    const again: LinkSocket = { ...old, state: { ...old.state, since: clock.now() }, send() {}, close() {} };
    sockets.push(again);
    acct.opened(again);
    expect(await call).toContain("disconnected before it answered");
  }));

  test("the last one it was plugged into, even if another went to sleep with it still in", () => onClock(async (clock) => {
    const { link, has } = account(clock.now);
    const home = link("home");
    await clock.pass(1000);
    const laptop = link("laptop");
    await clock.pass(1000);
    laptop.plug();
    expect(has()).toBe("laptop");
    // The laptop is shut and says nothing more.
    await clock.pass(1000);
    home.plug();
    expect(has()).toBe("home");
    // The same news twice doesn't count as plugging it in.
    await clock.pass(1000);
    laptop.again();
    expect(has()).toBe("home");
    home.unplug();
    expect(has()).toBe("laptop");
  }));
});

test("doctor on a real port ends without an error", async () => {
  const ran = await Promise.all([1, 2, 3].map(async () => {
    const unit = new PluggedUnit(mkdtempSync(join(tmp, "dev-")));
    cleanup.push(() => unit.end());
    await unit.plug();
    return computer("http://127.0.0.1:1").cli("doctor", "--port", unit.serial, "--midi", unit.midi);
  }));
  for (const r of ran) {
    expect(r.out).toContain("unit: project 1");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
  }
});
