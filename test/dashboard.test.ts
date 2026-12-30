/** Who can see the owner's dashboard, asked of the real server with tokens signed the way Cloudflare Access signs them. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { LocalAccount } from "../src/link/account";
import { ownerOnly } from "../src/server/access";
import { Directory } from "../src/server/directory";
import { serve, type Host } from "../src/server/host";
import { dashboardPage } from "../src/server/pages";
import { open, run } from "./run";

const HOST = "stats.example.test", OWNER = "owner@example.test", AUD = "the-dashboard";
const tmp = mkdtempSync(join(tmpdir(), "404-agent-dashboard-"));
let team: ReturnType<typeof Bun.serve>, srv: Host;
const unset: Host[] = [], close: Array<() => Promise<void>> = [];
let ours: CryptoKeyPair, theirs: CryptoKeyPair;

beforeAll(async () => {
  [ours, theirs] = (await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")])) as unknown as [CryptoKeyPair, CryptoKeyPair];
  const keys = [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }];
  team = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (new URL(r.url).pathname === "/cdn-cgi/access/certs" ? Response.json({ keys }) : new Response("", { status: 404 })) });
  const start = async (dir: string, allowed: ReturnType<typeof ownerOnly>) => {
    const s = await open(serve({ port: 0, hostname: "127.0.0.1", dir: join(tmp, dir), version: "test", statsKey: "stats-password", dashboard: { host: HOST, allowed } }));
    close.push(s.close);
    return s.value;
  };
  const all = { team: issuer(), audience: AUD, email: OWNER };
  srv = await start("on", ownerOnly(all));
  for (const missing of ["team", "audience", "email"]) for (const value of [undefined, ""]) unset.push(await start(`unset-${unset.length}`, ownerOnly({ ...all, [missing]: value })));
});
afterAll(async () => { void team.stop(true); await Promise.all(close.map((c) => c())); });

const issuer = () => `http://127.0.0.1:${team.port}`;
const token = (o: { email?: string; aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT(o.email === "" ? {} : { email: o.email ?? OWNER }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.iss ?? issuer()).setAudience(o.aud ?? AUD).setIssuedAt().setExpirationTime(o.exp ?? "5m").sign(o.key ?? ours.privateKey);
const get = (path = "/", headers: Record<string, string> = {}, host = HOST, url = srv.url) => fetch(url + path, { headers: { ...headers, host }, redirect: "manual" });
const signedIn = async (o?: Parameters<typeof token>[0]) => ({ "cf-access-jwt-assertion": await token(o) });

/** What a person reads: the page without its markup. */
const words = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("the owner's dashboard", () => {
  test("the owner sees it, with the server's own numbers", async () => {
    expect(words(await (await get("/", await signedIn())).text())).toContain(" 0 new accounts this week");
    await run(new LocalAccount(srv.url, join(tmp, "account.json"), false).ensure());
    const r = await get("/", await signedIn());
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(words(await r.text())).toContain(" 1 new accounts this week");
    expect((await get("/", await signedIn({ email: OWNER.toUpperCase() }))).status).toBe(200);
  });

  test("nobody else does", async () => {
    const strangers: Record<string, Record<string, string>> = {
      "no sign-in": {},
      "someone else": await signedIn({ email: "someone@example.test" }),
      "no email": await signedIn({ email: "" }),
      "another app's sign-in": await signedIn({ aud: "another-app" }),
      "another team": await signedIn({ iss: "https://other.cloudflareaccess.com" }),
      "a forged signature": await signedIn({ key: theirs.privateKey }),
      "an old sign-in": await signedIn({ exp: "-1m" }),
      "nonsense": { "cf-access-jwt-assertion": "a.b.c" },
      "just the email header": { "cf-access-authenticated-user-email": OWNER },
      "the stats key": { authorization: `Basic ${btoa("x:stats-password")}` },
    };
    for (const [who, headers] of Object.entries(strangers)) for (const path of ["/", "/stats", "/stats.json", "/mcp", "/health"]) {
      const r = await get(path, headers);
      expect([who, path, r.status, await r.text()]).toEqual([who, path, 403, "This page is private.\n"]);
    }
  });

  test("it's closed to everyone, the owner too, until all of Access is set up", async () => {
    for (const s of unset) expect((await get("/", await signedIn(), HOST, s.url)).status).toBe(403);
  });

  test("on the server's other addresses, signing in changes nothing", async () => {
    for (const host of ["mcp.example.test", "404-agent.example.workers.dev"]) for (const path of ["/", "/stats", "/stats.json", "/dashboard"]) {
      const see = async (headers: Record<string, string>) => { const r = await get(path, { ...headers, accept: "text/html" }, host); return [host, path, r.status, await r.text()]; };
      const stranger = await see({});
      expect(await see(await signedIn())).toEqual(stranger);
      if (path.startsWith("/stats")) expect(stranger[2]).toBe(401);
    }
  });
});

test("the answer counts each account once, this week against the week before", async () => {
  const db = new Database(":memory:");
  const d = new Directory({ all: (q: string, ...p: Array<string | number | null>) => db.query(q).all(...p) as never[] });
  const now = Date.parse("2026-12-29T12:00:00Z"), DAY = 86_400_000;
  const used = (account: string, days: number, ok = true) => { d.created(account, now - 20 * DAY); d.called({ account, client: "<Claude>", tool: "status", ok, ms: 5 }, now - days * DAY); };
  const page = () => dashboardPage(d.report(30, now), "n");
  expect(words(page())).toContain("No. Nobody used 404-agent this week.");
  // The edges: 6 days ago is this week, 13 is the week before, 14 is neither.
  used("e", 14); used("c", 13); used("a", 8); used("b", 6); used("a", 1, false); used("a", 0);
  expect(d.report(30, now).totals).toMatchObject({ active7: 2, activeWeekBefore: 2, lastCallAt: now });
  expect(words(page())).toContain("Yes. 2 accounts used 404-agent this week.");
  expect(words(page())).toContain(" 3 tool calls this week 1 of those calls failed ");
  used("f", 0);
  expect(words(page())).toContain("Yes. 3 accounts used 404-agent this week. 1 more than the week before.");
  // An app picks its own name, so it could try to put a script on the owner's page.
  expect(page()).not.toContain("<Claude>");
});
