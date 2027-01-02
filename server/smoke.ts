// Use a running server the way a person does, with the real CLI and a simulated 404, then delete what it made.
// It says it's a test all along, so none of it is counted (server/dashboard.ts checks that people are).
//   bun server/smoke.ts [https://mcp.404agent.dev]      STATS_KEY=... also checks the stats
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { marks } from "../src/link/mark";
import type { Rows } from "../src/server/directory";
import { bearerAccount, toBase64Url } from "../src/server/signing";

const server = (process.argv[2] ?? "https://mcp.404agent.dev").replace(/\/$/, "");
const CLI = resolve(import.meta.dir, "../src/cli.ts");
const home = mkdtempSync(join(tmpdir(), "404-agent-smoke-"));
// XDG_CONFIG_HOME: so that it can't touch the real background link of whoever runs this.
const env = { ...process.env, XDG_CONFIG_HOME: home, SP404_AGENT_HOME: home, SP404_SERVER: server, SP404_AGENT_TEST: "1" };
const mark = marks(true);

const ok = (what: string, pass: unknown, detail: unknown = "") => {
  if (!pass) throw new Error(`FAILED: ${what} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  console.log(`ok  ${what}`);
};
async function cli(...args: string[]): Promise<string> {
  const p = Bun.spawn(["bun", CLI, ...args, "--fake"], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`404-agent ${args[0]}: ${err}`);
  return out;
}
async function connect(token: string, name: string) {
  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, ...mark } } }));
  const call = async (tool: string, args: Record<string, unknown> = {}, opts = {}) => {
    const r = (await client.callTool({ name: tool, arguments: args }, opts)) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call };
}
async function until(what: string, test: () => Promise<boolean>) {
  for (let i = 0; i < 40; i++) { if (await test()) return ok(what, true); await Bun.sleep(500); }
  ok(what, false, "(timed out)");
}
const stats = async () => (await fetch(`${server}/stats/export`, { headers: { authorization: `Basic ${btoa(`mat:${process.env.STATS_KEY}`)}` } })).json() as Promise<Rows>;

let link: ReturnType<typeof Bun.spawn> | undefined;
try {
  const health = (await (await fetch(`${server}/health`)).json()) as { ok: boolean; version: string };
  ok(`${server} is up`, health.ok, health);

  // An app that only has the address: 401, then its own sign-in, then an account nobody had to fill in a form for.
  const refused = await fetch(`${server}/mcp`, { method: "POST", body: "{}" });
  const meta = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "")?.[1];
  ok("a new app is sent to sign in", refused.status === 401 && meta);
  const resource = (await (await fetch(meta!)).json()) as { authorization_servers: string[]; resource: string };
  ok("the sign-in is for this address", resource.resource === `${server}/mcp`, resource);
  const as = (await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
  const redirect_uri = "http://localhost:33418/callback";
  const { client_id } = (await (await fetch(as.registration_endpoint!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Smoke test", redirect_uris: [redirect_uri] }) })).json()) as { client_id: string };
  const code_verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const code_challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code_verifier))));
  const ask = new URLSearchParams({ response_type: "code", client_id, redirect_uri, code_challenge, code_challenge_method: "S256", state: "x" });
  ok("the Connect page shows the app", (await (await fetch(`${as.authorization_endpoint}?${ask}`)).text()).includes("Connect Smoke test to your 404"));
  const back = await fetch(as.authorization_endpoint!, { method: "POST", body: ask, headers: { origin: server, ...mark }, redirect: "manual" });
  const code = new URL(back.headers.get("location") ?? "http://none").searchParams.get("code") ?? "";
  ok("pressing Connect sends the app a code", code, code ? "" : `${back.status} ${(await back.text()).slice(0, 300)}`);
  const token = await fetch(as.token_endpoint!, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier }) });
  const { access_token, ...rest } = (await token.json()) as { access_token: string };
  ok("it makes an account and gives the app a key", access_token?.startsWith("sp404_"), `${token.status} ${JSON.stringify(rest)}`);

  const app = await connect(access_token, "smoke-app");
  ok("it gets the tools", (await app.client.listTools()).tools.length > 35);
  const told = (await app.call("status")).text;
  const linkCode = /404-agent link (\S+)/.exec(told)?.[1];
  ok("its first call says how to link the 404", linkCode, told);

  // The computer already has an account of its own, from connecting another agent.
  const config = JSON.parse(await cli("setup", "json")) as { mcpServers: Record<string, { headers: { Authorization: string } }> };
  const key = Object.values(config.mcpServers)[0]!.headers.Authorization.replace("Bearer ", "");
  ok("404-agent setup makes an account and a key for the agent", key.startsWith("sp404_"));
  ok("the code links the app to this computer", (await cli("link", linkCode!)).includes("Smoke test can use this 404 now"));

  link = Bun.spawn(["bun", CLI, "link", "--foreground", "--fake"], { env, stdout: "ignore", stderr: "ignore" });
  await until("the computer links", async () => (await cli("account")).includes("linked, 404 plugged in"));

  const agent = await connect(key, "smoke-agent");
  ok("both reach the same 404", JSON.parse((await agent.call("status")).text).project.name === "DEMO BEAT" && !(await app.call("status")).isError);
  const set = await agent.call("set_pad", { pad: "A1", settings: { level: 77 } });
  ok("one changes a pad", !set.isError && JSON.parse(set.text).settings.level === 77, set.text);
  ok("the other undoes it", (await app.call("undo")).text.includes("undone"));
  const seen: string[] = [];
  await agent.call("events", { listenMs: 2500 }, { onprogress: (p: { message?: string }) => seen.push(p.message ?? "") });
  ok("progress comes through during a listen", seen.length > 0);

  await agent.client.close();
  await app.client.close();
  if (process.env.STATS_KEY) {
    // Its own accounts only: the totals move with everybody else.
    const rows = await stats(), mine = [key, access_token].map((k) => bearerAccount(k)!);
    ok("the stats answer", Array.isArray(rows.usage) && Array.isArray(rows.accounts), Object.keys(rows));
    ok("none of this was counted", mine.every((id) => id && !JSON.stringify(rows).includes(id)));
  }
} finally {
  link?.kill();
  await link?.exited;
  if (await Bun.file(join(home, "account.json")).exists()) {
    ok("deleting the account works", (await cli("account", "delete")).startsWith("Deleted"));
  }
  rmSync(home, { recursive: true, force: true });
}
console.log("all good");
process.exit(0);
