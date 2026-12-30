// Open the owner's dashboard on a local `wrangler dev`, with a stand-in for Cloudflare Access that signs people in.
// It checks the settings reach the Worker under the right names, and that the owner sees people's usage and not a test's.
// CI runs it. This server is a throwaway, so some of what it does here poses as a person.
//   server/.dev.vars:  STATS_KEY=ci  DASHBOARD_HOST=127.0.0.1  ACCESS_TEAM=http://127.0.0.1:8788  ACCESS_AUD=ci  OWNER_EMAIL=owner@example.test
//   bun server/dashboard.ts [8787 8788]      the server's port, and the one in ACCESS_TEAM
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Effect } from "effect";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { LocalAccount } from "../src/link/account";
import { marks } from "../src/link/mark";

const [port = "8787", team = "8788"] = process.argv.slice(2);
const SERVER = `http://localhost:${port}`, DASHBOARD = `http://127.0.0.1:${port}`, TEAM = `http://127.0.0.1:${team}`;
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }];
const access = Bun.serve({ port: Number(team), hostname: "127.0.0.1", fetch: (r) => (new URL(r.url).pathname === "/cdn-cgi/access/certs" ? Response.json({ keys }) : new Response("", { status: 404 })) });

const signedIn = async (email: string) => ({
  "cf-access-jwt-assertion": await new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(TEAM).setAudience("ci").setIssuedAt().setExpirationTime("5m").sign(privateKey),
});
const get = async (url: string, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { headers, redirect: "manual" });
  return { status: r.status, text: await r.text() };
};
const ok = (what: string, pass: boolean, detail: unknown) => {
  if (!pass) throw new Error(`FAILED: ${what} ${JSON.stringify(detail)}`);
  console.log(`ok  ${what}`);
};

const home = mkdtempSync(join(tmpdir(), "404-agent-dashboard-"));
const computer = new LocalAccount(SERVER, join(home, "account.json"), false), robot = new LocalAccount(SERVER, join(home, "robot.json"), true);
/** Connect an app and make one call. */
async function use(token: string, name: string, test: boolean) {
  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${SERVER}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, ...marks(test) } } }));
  await client.callTool({ name: "status", arguments: {} });
  await client.close();
}
try {
  const owner = await signedIn("owner@example.test");
  const newAccounts = async () => {
    const page = await get(DASHBOARD, owner);
    const shown = /([\d,]+) new accounts this week/.exec(page.text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "))?.[1];
    ok("the owner sees the dashboard", page.status === 200 && shown !== undefined, page);
    return Number(shown!.replace(/,/g, ""));
  };
  const before = await newAccounts();
  await Effect.runPromise(robot.ensure());
  ok("a test's account doesn't", (await newAccounts()) === before, before);
  await Effect.runPromise(computer.ensure());
  const after = await newAccounts();
  ok("a new account shows up on it", after === before + 1, { before, after });

  // On one key, the test first: once the person's call is there, the test's would be too.
  const token = await Effect.runPromise(computer.agentKey("x"));
  await use(token, "a-robot", true);
  await use(token, "a-person", false);
  let page = "";
  // The server counts a call after it answers.
  for (let i = 0; i < 40 && !/a-person<\/td><td>1<\/td><td>1<\/td><td>1</.test(page); i++) { if (i) await Bun.sleep(250); page = (await get(DASHBOARD, owner)).text; }
  ok("a person's call is counted", /a-person<\/td><td>1<\/td><td>1<\/td><td>1</.test(page), page);
  ok("a test's isn't, on the same key", !page.includes("a-robot"), page);

  for (const [who, headers] of [["no sign-in", {}], ["someone else", await signedIn("someone@example.test")]] as const) {
    const r = await get(DASHBOARD, headers);
    ok(`${who}: refused`, r.status === 403 && r.text === "This page is private.\n", r);
  }
} finally {
  for (const a of [computer, robot]) if (await Effect.runPromise(a.key)) await Effect.runPromise(a.destroy());
  rmSync(home, { recursive: true, force: true });
  void access.stop(true);
}
console.log("all good");
