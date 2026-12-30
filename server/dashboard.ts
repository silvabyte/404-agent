// Open the owner's dashboard on a local `wrangler dev`, with a stand-in for Cloudflare Access that signs people in.
// It checks the settings reach the Worker under the right names, and that the owner sees real usage. CI runs it.
//   server/.dev.vars:  STATS_KEY=ci  DASHBOARD_HOST=127.0.0.1  ACCESS_TEAM=http://127.0.0.1:8788  ACCESS_AUD=ci  OWNER_EMAIL=owner@example.test
//   bun server/dashboard.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Effect } from "effect";
import { LocalAccount } from "../src/link/account";

const SERVER = "http://localhost:8787", DASHBOARD = "http://127.0.0.1:8787", TEAM = "http://127.0.0.1:8788";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }];
const access = Bun.serve({ port: 8788, hostname: "127.0.0.1", fetch: (r) => (new URL(r.url).pathname === "/cdn-cgi/access/certs" ? Response.json({ keys }) : new Response("", { status: 404 })) });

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
const computer = new LocalAccount(SERVER, join(home, "account.json"));
try {
  const owner = await signedIn("owner@example.test");
  const newAccounts = async () => {
    const page = await get(DASHBOARD, owner);
    const shown = /([\d,]+) new accounts this week/.exec(page.text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "))?.[1];
    ok("the owner sees the dashboard", page.status === 200 && shown !== undefined, page);
    return Number(shown!.replace(/,/g, ""));
  };
  const before = await newAccounts();
  await Effect.runPromise(computer.ensure());
  const after = await newAccounts();
  ok("a new account shows up on it", after === before + 1, { before, after });

  for (const [who, headers] of [["no sign-in", {}], ["someone else", await signedIn("someone@example.test")]] as const) {
    const r = await get(DASHBOARD, headers);
    ok(`${who}: refused`, r.status === 403 && r.text === "This page is private.\n", r);
  }
} finally {
  if (await Effect.runPromise(computer.key)) await Effect.runPromise(computer.destroy());
  rmSync(home, { recursive: true, force: true });
  void access.stop(true);
}
console.log("all good");
