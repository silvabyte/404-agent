/** The hosted server end to end: the real HTTP server, real MCP clients, and a link to a simulated 404. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect, Fiber, Layer } from "effect";
import { CATALOGUE, catalogue } from "../scripts/catalogue";
import { LocalAccount } from "../src/link/account";
import { Link } from "../src/link/link";
import { marks } from "../src/link/mark";
import { askRelease, linkSocket, listen } from "../src/link/release";
import { unitFile } from "../src/link/service";
import { Session } from "../src/live/session";
import { remoteFiles } from "../src/mcp/files";
import { localClient } from "../src/mcp/local";
import { computerLayer, createServer } from "../src/mcp/server";
import type { Rows } from "../src/server/directory";
import { serve, type Host } from "../src/server/host";
import { okRedirect, sameRedirect } from "../src/server/oauth";
import { bearerAccount, newKeyPair, sha256, sign, toBase64Url } from "../src/server/signing";
import { open, run } from "./run";
import { secondsAgo, until } from "./wait";

const tmp = mkdtempSync(join(tmpdir(), "404-agent-server-"));
const STATS = "stats-password";
let srv: Host;
const cleanup: Array<() => Promise<unknown>> = [];

let stop: () => Promise<void>;
beforeAll(async () => { ({ value: srv, close: stop } = await open(serve({ port: 0, hostname: "127.0.0.1", dir: join(tmp, "server"), version: "test", statsKey: STATS, limits: { accounts: 1000, calls: 1000 } }))); });
afterAll(async () => { await Promise.all(cleanup.map((c) => c().catch(() => {}))); await stop(); });

let n = 0;
/** `counted`: somebody's, not a test's. */
const computer = (o: { counted?: boolean } = {}) => new LocalAccount(srv.url, join(tmp, `pc-${++n}`, "account.json"), !o.counted);

/** Run the link for a computer, on a simulated 404. */
async function link(a: LocalAccount, o: { idleMs?: number } = {}) {
  const home = mkdtempSync(join(tmp, "h-"));
  const folder = (d: string) => { const p = join(home, d); mkdirSync(p, { recursive: true }); return p; };
  const live = Session.layer({ fake: true, firmware: "stock", midiMap: { mode: "A" }, patternsDir: () => folder("patterns"), historyDir: () => join(home, "history") });
  const opened = await open(Effect.gen(function* () {
    const context = yield* Layer.build(Layer.mergeAll(live, computerLayer({ storeDir: () => folder("projects"), files: remoteFiles(home) })));
    return yield* Effect.gen(function* () {
      const session = yield* Session;
      const tools = yield* localClient(yield* createServer("test"), "test");
      const link = new Link({ server: srv.url, key: a.key, session, tools, version: "1.2.3", plugged: () => true, log: () => {}, ...o });
      return { session, link, running: yield* Effect.forkScoped(link.run()) };
    }).pipe(Effect.provide(context));
  }));
  const { session, link: l, running } = opened.value;
  const ended = run(Fiber.join(running)).catch(() => null);
  cleanup.push(opened.close);
  await until(async () => (await run(a.info())).computers.some((c) => c.version === "1.2.3"));
  return { link: l, session, ended, stop: opened.close };
}

async function agent(token: string, name = "test-app", url = srv.url, headers: Record<string, string> = {}) {
  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } } }));
  cleanup.push(() => client.close());
  const call = async (tool: string, args: Record<string, unknown> = {}, opts = {}) => {
    const r = (await client.callTool({ name: tool, arguments: args }, opts)) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call };
}
const report = async () => (await (await fetch(`${srv.url}/stats.json`, { headers: { authorization: `Basic ${btoa(`mat:${STATS}`)}` } })).json()) as import("../src/server/directory").Report;

/** An app connecting with only the URL, as a browser would do it. */
async function oauth(o: { cookie?: string; code?: string; app?: string; headers?: Record<string, string> } = {}) {
  const redirect = "http://localhost:5555/callback";
  const reg = (await (await fetch(`${srv.url}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: o.app ?? "Claude", redirect_uris: [redirect] }) })).json()) as { client_id: string };
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
  const headers: Record<string, string> = { ...o.headers, ...(o.cookie ? { cookie: o.cookie } : {}) };
  const page = await (await fetch(`${srv.url}/oauth/authorize?${q}`, { headers })).text();
  if (o.code) q.set("code", o.code);
  const done = await fetch(`${srv.url}/oauth/authorize`, { method: "POST", body: q.toString(), headers: { ...headers, origin: srv.url }, redirect: "manual" });
  const to = done.headers.get("location") ? new URL(done.headers.get("location")!) : null;
  const exchange = (v = verifier) => fetch(`${srv.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: to!.searchParams.get("code")!, client_id: reg.client_id, redirect_uri: redirect, code_verifier: v }) });
  return { page, done, to, exchange, query: q, cookie: done.headers.get("set-cookie")?.split(";")[0] };
}

describe("computer first", () => {
  test("an account is made on its own, and an agent plays the linked 404", async () => {
    const a = computer();
    expect(await run(a.ensure())).toEqual({ created: true });
    expect(await run(a.ensure())).toEqual({ created: false });
    await link(a);
    const { client, call } = await agent(await run(a.agentKey("Claude Code")));
    expect((await client.listTools()).tools.length).toBeGreaterThan(35);
    expect(client.getInstructions()).toContain("File paths are on that computer");
    expect(JSON.parse((await call("status")).text).project.name).toBe("DEMO BEAT");
    const set = await call("set_pad", { pad: "A1", settings: { level: 77 } });
    expect(JSON.parse(set.text).settings.level).toBe(77);
    expect((await call("undo")).text).toContain("undone");
    expect((await client.getPrompt({ name: "jam", arguments: { focus: "dub" } })).messages[0]!.content).toMatchObject({ text: expect.stringContaining("Focus: dub") });
    expect(((await client.readResource({ uri: "sp404://guide" })).contents[0] as { text: string }).text).toContain("Firmware: stock");
    expect(((await client.readResource({ uri: "sp404://guide/doom-os" })).contents[0] as { text: string }).text).toContain("load_instrument");
    // Hidden files on the computer are out of reach.
    expect(await call("write_file", { path: "SD:x.txt", fromFile: "~/.bashrc" })).toMatchObject({ isError: true, text: expect.stringContaining("hidden") });

    const info = await run(a.info());
    expect(info.keys.map((k) => k.kind).sort()).toEqual(["agent", "computer"]);
    expect(info.computers).toMatchObject([{ unit: { connected: true, firmware: "stock" } }]);
    // Windows keeps other users out of the home folder itself.
    if (process.platform !== "win32") expect(statSync(join(tmp, `pc-${n}`, "account.json")).mode & 0o777).toBe(0o600);
  });

  test("progress and cancelling reach the computer", async () => {
    const a = computer();
    await run(a.ensure());
    const { link: l } = await link(a);
    const { call } = await agent(await run(a.agentKey("x")));
    const seen: string[] = [];
    await call("events", { listenMs: 1500 }, { onprogress: (p: { message?: string }) => seen.push(p.message ?? "") });
    expect(seen.join()).toContain("listening");
    const stop = new AbortController();
    const waiting = call("events", { listenMs: 30_000 }, { signal: stop.signal }).catch((e) => e);
    await until(() => l.busy);
    stop.abort();
    await waiting;
    await until(() => !l.busy);
  });

  test("lets go of the 404 when asked or idle, and takes it back on the next call", async () => {
    const a = computer();
    await run(a.ensure());
    const { link: l, session } = await link(a);
    const sock = linkSocket(mkdtempSync(join(tmp, "l-")));
    const door = await open(listen(sock, l.release()));
    const { call } = await agent(await run(a.agentKey("x")));
    await call("status");
    expect(session.client).not.toBeNull();
    expect(await run(askRelease(sock))).toBe("ok");
    expect(session.client).toBeNull();
    expect(JSON.parse((await call("status")).text).project.name).toBe("DEMO BEAT");
    const stop = new AbortController();
    const waiting = call("events", { listenMs: 30_000 }, { signal: stop.signal }).catch((e) => e);
    await until(() => l.busy);
    expect(await run(askRelease(sock))).toBe("busy");
    stop.abort();
    await waiting;
    await door.close();
    expect(await run(askRelease(sock))).toBe("none");
  });
});

describe("agent first", () => {
  test("Connect makes an account, the first tool call gives the link command, and the code links a computer", async () => {
    const o = await oauth({ app: "<b>Claude</b>" });
    expect(o.page).toContain("Connect &#60;b&#62;Claude");
    expect(o.done.status).toBe(303);
    expect(o.to!.searchParams.get("state")).toBe("s1");
    expect(o.to!.searchParams.get("iss")).toBe(srv.url);
    const { access_token } = (await (await o.exchange()).json()) as { access_token: string };
    expect((await o.exchange()).status).toBe(400); // good once
    const { client, call } = await agent(access_token);
    expect((await client.listTools()).tools.length).toBeGreaterThan(35);
    const told = await call("status");
    expect(told.isError).toBe(true);
    const code = /404-agent link (\S+) --server (\S+)/.exec(told.text)!;
    expect(code[2]).toBe(srv.url);

    const a = computer();
    expect(await run(a.join(code[1]!.toLowerCase()))).toEqual(["<b>Claude</b>"]);
    await expect(run(computer().join(code[1]!))).rejects.toThrow("already used");
    const linked = await link(a);
    expect(JSON.parse((await call("status")).text).project.name).toBe("DEMO BEAT");
    await linked.stop();
    await until(async () => !(await run(a.info())).computers.length);
    expect((await call("status")).text).toContain("is offline");

    // The same browser adds a second app to the same account, with nothing to type.
    const second = await oauth({ cookie: o.cookie, app: "ChatGPT" });
    expect(second.page).not.toContain('name="code"');
    await second.exchange();
    expect((await run(a.info())).keys.filter((k) => k.kind === "agent").map((k) => k.name)).toEqual(["<b>Claude</b>", "ChatGPT"]);
  });

  test("a code from the computer connects an app to its account", async () => {
    const a = computer();
    await run(a.ensure());
    const o = await oauth({ code: await run(a.code()), app: "claude.ai" });
    expect((await o.exchange()).status).toBe(200);
    expect((await run(a.info())).keys.map((k) => k.name)).toContain("claude.ai");
    const wrong = await oauth({ code: "AAAA-AAAA" });
    expect(wrong.done.status).toBe(400);
    expect(await wrong.done.text()).toContain("already used");
  });

  test("a computer with an account joins the two: agents on both keep working", async () => {
    const a = computer();
    await run(a.ensure());
    await link(a);
    const old = await agent(await run(a.agentKey("Claude Code")));
    const o = await oauth({ app: "ChatGPT" });
    const { access_token } = (await (await o.exchange()).json()) as { access_token: string };
    const fresh = await agent(access_token);
    const code = /link (\S+)/.exec((await fresh.call("status")).text)![1]!;
    const before = (await report()).totals.accounts;
    expect(await run(a.join(code))).toEqual(["ChatGPT"]);
    expect((await fresh.call("status")).isError).toBe(false);
    expect((await old.call("status")).isError).toBe(false);
    expect((await report()).totals.accounts).toBe(before - 1);
    expect((await run(a.info())).keys.filter((k) => k.kind === "agent").map((k) => k.name).sort()).toEqual(["ChatGPT", "Claude Code"]);
  });
});

describe("security", () => {
  test("no key, a made-up key or a removed key gets a 401 that starts the sign-in", async () => {
    const post = (token?: string) => fetch(`${srv.url}/mcp`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: "{}" });
    expect((await post()).status).toBe(401);
    expect((await post()).headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${srv.url}/.well-known/oauth-protected-resource/mcp"`);
    expect((await post(`sp404_${"a".repeat(24)}_${"b".repeat(43)}`)).status).toBe(401);
    const a = computer();
    await run(a.ensure());
    const token = await run(a.agentKey("Old Laptop"));
    const { call } = await agent(token);
    await call("status");
    expect((await run(a.remove("old laptop"))).length).toBe(1);
    expect((await post(token)).status).toBe(401);
  });

  test("a signed request works once, only as signed, and only for a few minutes", async () => {
    const a = computer();
    await run(a.ensure());
    const url = `${srv.url}/v1/account`;
    const get = (authorization: string, u = url) => fetch(u, { headers: { authorization } }).then((r) => r.status);
    const once = await run(sign((await run(a.key))!, "GET", url));
    expect(await get(once)).toBe(200);
    expect(await get(once)).toBe(401);
    expect(await get(await run(sign((await run(a.key))!, "DELETE", url)))).toBe(401);
    expect(await get(await run(sign((await run(a.key))!, "GET", url)), `${url}?x=1`)).toBe(401);
    expect(await get(await run(sign((await run(a.key))!, "GET", url, "", secondsAgo(400))))).toBe(401);
    const other = computer();
    await run(other.ensure());
    expect(await get(await run(sign({ ...(await run(a.key))!, privateKey: (await run(other.key))!.privateKey }, "GET", url)))).toBe(401);
  });

  test("an agent's key can't manage the account or pose as the computer", async () => {
    const a = computer();
    await run(a.ensure());
    const headers = { authorization: `Bearer ${await run(a.agentKey("x"))}` };
    for (const [method, path] of [["GET", "/v1/account"], ["DELETE", "/v1/account"], ["POST", "/v1/keys"], ["POST", "/v1/codes"], ["GET", "/v1/computer"]]) expect((await fetch(srv.url + path, { method, headers })).status).toBe(403);
  });

  test("a code given to an agent links the first computer and nothing after", async () => {
    const o = await oauth();
    const { access_token } = (await (await o.exchange()).json()) as { access_token: string };
    const { call } = await agent(access_token);
    const codes = [1, 2, 3].map(async () => /link (\S+)/.exec((await call("status")).text)![1]!);
    const [first, second, third] = await Promise.all(codes);
    await run(computer().join(first!));
    await expect(run(computer().join(second!))).rejects.toThrow("already has a computer");
    expect((await oauth({ code: third })).done.status).toBe(400);
  });

  test("an app that connects while two accounts join still gets a working key", async () => {
    const o = await oauth(), first = await oauth({ cookie: o.cookie });
    const { access_token } = (await (await first.exchange()).json()) as { access_token: string };
    const code = /link (\S+)/.exec((await (await agent(access_token)).call("status")).text)![1]!;
    const a = computer();
    await run(a.ensure());
    await run(a.join(code));
    const late = (await (await o.exchange()).json()) as { access_token: string };
    expect((await (await agent(late.access_token)).client.listTools()).tools.length).toBeGreaterThan(35);
  });

  test("the link gives up on a server that never answers the upgrade, and tries again", async () => {
    let dials = 0;
    const mute = Bun.serve({ port: 0, fetch: (r) => (r.url.endsWith("/v1/computer") ? (dials++, new Promise<Response>(() => {})) : Response.json({})) });
    const a = computer();
    await run(a.ensure());
    const l = new Link({ server: `http://127.0.0.1:${mute.port}`, key: a.key, session: { firmware: "stock", playing: false, start: () => Effect.void, close: () => Effect.void }, tools: { callTool: () => Effect.die("nobody calls") }, version: "x", plugged: () => true, log: () => {}, dialMs: 100 });
    const dialing = Effect.runFork(l.run());
    await until(() => dials >= 2);
    await run(Fiber.interrupt(dialing));
    void mute.stop(true);
  });

  test("removing a computer ends its link", async () => {
    const a = computer(), b = computer();
    await run(a.ensure());
    await run(b.join(await run(a.code())));
    const { ended } = await link(b);
    await run(a.remove((await run(b.key))!.keyId));
    expect(await ended).toContain("no longer on the account");
  });

  test("a computer that stops answering is reported offline", async () => {
    // Its own server: a short deadline on the shared one would fail the simulated 404s on a slow machine.
    const { value: quick, close } = await open(serve({ port: 0, hostname: "127.0.0.1", dir: join(tmp, "quick"), version: "test", statsKey: STATS, timing: { ackMs: 300, callMs: 20_000 } }));
    cleanup.push(close);
    const a = new LocalAccount(quick.url, join(tmp, "quick-pc", "account.json"));
    await run(a.ensure());
    const url = `${quick.url}/v1/computer`;
    const ws = new WebSocket(url.replace("http", "ws"), { headers: { authorization: await run(sign((await run(a.key))!, "GET", url)) } } as never);
    await new Promise((r) => { ws.onopen = r; });
    const { call } = await agent(await run(a.agentKey("x")), "test-app", quick.url);
    expect((await call("status")).text).toContain("is offline");
  });

  test("with no computer linked, the one to turn on is the one the 404 was on, not the one last used", async () => {
    const laptop = computer();
    await run(laptop.ensure());
    const { stop: shut } = await link(laptop);
    // Another computer on the account, with a name of its own, without a 404.
    const pair = await run(newKeyPair), body = JSON.stringify({ code: await run(laptop.code()), publicKey: pair.publicKey, name: "desk" });
    const { account, key } = (await (await fetch(`${srv.url}/v1/link`, { method: "POST", body })).json()) as { account: string; key: { id: string } };
    const { call } = await agent(await run(laptop.agentKey("x")));
    await shut();
    const url = `${srv.url}/v1/account`, used = await fetch(url, { headers: { authorization: await run(sign({ account, keyId: key.id, privateKey: pair.privateKey }, "GET", url)) } });
    expect(used.status).toBe(200);
    await until(async () => !(await run(laptop.info())).computers.length);
    const said = (await call("status")).text;
    expect(said).toContain("is offline");
    expect(said).not.toContain("(desk)");
  });

  test("the sign-in refuses unsafe redirects, other sites' forms, and a wrong verifier", async () => {
    for (const bad of ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,x", "https://a.example/#x", "nope"]) expect(okRedirect(bad)).toBe(false);
    for (const good of ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:9/cb", "cursor://anysphere.cursor/cb"]) expect(okRedirect(good)).toBe(true);
    expect(sameRedirect("http://localhost:1/cb", "http://localhost:2/cb")).toBe(true);
    expect(sameRedirect("http://localhost:1/cb", "http://localhost:2/other")).toBe(false);
    expect(sameRedirect("https://a.example/cb", "https://a.example:8443/cb")).toBe(false);
    const o = await oauth();
    expect((await o.exchange("x".repeat(43))).status).toBe(400);
    const forged = await fetch(`${srv.url}/oauth/authorize`, { method: "POST", body: o.query.toString(), headers: { origin: "https://evil.example" }, redirect: "manual" });
    expect(forged.status).toBe(403);
    o.query.set("redirect_uri", "https://evil.example/cb");
    expect((await fetch(`${srv.url}/oauth/authorize?${o.query}`)).status).toBe(400);
  });

  test("only hashes and public keys are stored", async () => {
    const a = computer();
    await run(a.ensure());
    const token = await run(a.agentKey("x"));
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(tmp, "server", "accounts", `${(await run(a.key))!.account}.sqlite`), { readonly: true });
    const dump = JSON.stringify(db.query("SELECT * FROM keys").all());
    db.close();
    expect(dump).toContain(await run(sha256(token)));
    expect(dump).not.toContain(token);
    expect(dump).not.toContain((await run(a.key))!.privateKey);
  });
});

describe("usage", () => {
  test("counts accounts, apps and tools behind the stats key, and forgets a deleted account", async () => {
    expect((await fetch(`${srv.url}/stats`)).status).toBe(401);
    expect((await fetch(`${srv.url}/stats`, { headers: { authorization: `Basic ${btoa("mat:wrong")}` } })).status).toBe(401);
    const before = await report();
    const a = computer({ counted: true });
    await run(a.ensure());
    const { link: l } = await link(a);
    const { call } = await agent(await run(a.agentKey("Claude Code")), "Counted App");
    await call("status");
    await call("status");
    await call("read_pad", { pad: "Z9" });
    await call("no_such_tool").catch(() => {});
    const now = await report();
    expect(now.totals.accounts).toBe(before.totals.accounts + 1);
    expect(now.totals.linked).toBe(before.totals.linked + 1);
    expect(now.clients.find((c) => c.client === "Counted App")).toMatchObject({ accounts: 1, connects: 1, calls: 4 });
    expect(now.tools.find((t) => t.tool === "read_pad")!.errors).toBe(1);
    expect(now.tools.map((t) => t.tool)).not.toContain("no_such_tool");
    expect(now.totals.calls).toBe(before.totals.calls + 4);
    expect(now.daily.reduce((sum, d) => sum + d.calls, 0)).toBe(now.totals.calls);
    const page = await (await fetch(`${srv.url}/stats?days=7`, { headers: { authorization: `Basic ${btoa(`mat:${STATS}`)}` } })).text();
    expect(page).toContain("Counted App");
    expect(page).toContain("accounts active this week");
    const during = call("events", { listenMs: 20_000 });
    await until(() => l.busy);
    await run(a.destroy());
    expect((await during).text).toContain("account was deleted");
    const after = await report();
    expect(after.totals).toEqual(before.totals);
    expect(after.clients.some((c) => c.client === "Counted App")).toBe(false);
    expect(await run(a.ensure())).toEqual({ created: true });
  });

  test("the owner can take an app's or an account's counts out, and gets back every row that's gone", async () => {
    const as = (password: string) => ({ authorization: `Basic ${btoa(`:${password}`)}` });
    const ask = async (method: string, path: string, headers = as(STATS)) => { const r = await fetch(srv.url + path, { method, headers }); return { status: r.status, body: r.ok ? await r.json() : null }; };
    const rows = async () => (await ask("GET", "/stats/export")).body as Rows;
    const a = computer({ counted: true });
    await run(a.ensure());
    const id = (await run(a.info())).id, token = await run(a.agentKey("x")), noise = await run(a.agentKey("y"));
    // No computer is linked, so these calls fail. They count all the same.
    await (await agent(token, "Kept App")).call("status");
    const loud = await agent(noise, "Noisy App");
    for (const tool of ["status", "status", "read_pad"]) await loud.call(tool);
    const before = await rows();

    for (const [method, path] of [["GET", "/stats/export"], ["DELETE", "/stats.json?app=Noisy+App"]] as const)
      for (const headers of [{}, as("wrong"), { authorization: `Bearer ${token}` }]) expect((await ask(method, path, headers as never)).status).toBe(401);
    for (const path of ["/stats.json", "/stats.json?app=", `/stats.json?app=Noisy+App&account=${id}`]) expect((await ask("DELETE", path)).status).toBe(400);
    expect(await rows()).toEqual(before);

    const gone = (await ask("DELETE", "/stats.json?app=Noisy+App")).body as Rows;
    expect(gone.usage.map((u) => [u.account, u.tool, u.calls])).toEqual(expect.arrayContaining([[id, "status", 2], [id, "read_pad", 1]]));
    const after = await rows();
    expect(after.accounts).toEqual(before.accounts);
    for (const t of ["usage", "connects"] as const) {
      expect(after[t]).toEqual(before[t].filter((r) => r.client !== "Noisy App") as never);
      expect(gone[t]).toHaveLength(before[t].length - after[t].length);
    }

    // Nobody's keys are touched. An account that's used again counts again.
    expect(((await ask("DELETE", `/stats.json?account=${id}`)).body as Rows).accounts).toMatchObject([{ id }]);
    expect(JSON.stringify(await rows())).not.toContain(id);
    await (await agent(token, "Kept App")).call("status");
    expect((await report()).accounts.find((x) => x.id === id)).toMatchObject({ calls: 1 });
  });

  test("an account a test makes in the browser isn't counted, unless somebody's own counted account joins it", async () => {
    const before = (await report()).totals;
    const bot = computer();
    await run(bot.ensure());
    const app = await oauth({ app: "Bot", headers: marks(true) });
    const { access_token } = (await (await app.exchange()).json()) as { access_token: string };
    await (await agent(access_token, "Bot", srv.url, marks(true))).call("status");
    expect((await report()).totals).toEqual(before);

    const person = await oauth({ app: "Person" });
    const { access_token: theirs } = (await (await person.exchange()).json()) as { access_token: string };
    const told = (await (await agent(theirs, "Person")).call("status")).text;
    await run(bot.join(/404-agent link (\S+)/.exec(told)![1]!));
    expect((await report()).totals).toMatchObject({ accounts: before.accounts + 1, calls: before.calls + 1 });
    expect((await report()).accounts.find((x) => x.id === bearerAccount(theirs))).toBeUndefined();
    expect((await report()).clients.find((c) => c.client === "Person")).toMatchObject({ accounts: 1, calls: 1 });
  });
});

test("the server's tool list matches the tools (bun scripts/catalogue.ts updates it)", async () => {
  expect(readFileSync(CATALOGUE, "utf8")).toBe(await run(catalogue));
});

test("the background service quotes odd paths", () => {
  const u = unitFile(["/home/a b/bun", "x%y", "$HOME"], { PATH: "/bin" });
  expect(u).toContain('ExecStart="/home/a b/bun" "x%%y" "$$HOME"');
  expect(u).toContain('Environment="PATH=/bin"');
});
