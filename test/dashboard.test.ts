/** Who can see the owner's dashboard, asked of the real server with tokens signed the way Cloudflare Access signs them. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ownerOnly } from "../src/server/access";
import { Directory } from "../src/server/directory";
import { serve } from "../src/server/host";

const HOST = "stats.example.test", OWNER = "owner@example.test", AUD = "the-dashboard";
const tmp = mkdtempSync(join(tmpdir(), "404-agent-dashboard-"));
let team: ReturnType<typeof Bun.serve>, srv: ReturnType<typeof serve>, unset: ReturnType<typeof serve>;
let ours: CryptoKeyPair, theirs: CryptoKeyPair;

beforeAll(async () => {
  [ours, theirs] = (await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")])) as unknown as [CryptoKeyPair, CryptoKeyPair];
  const keys = [{ ...(await exportJWK(ours.publicKey)), kid: "k1", alg: "RS256" }];
  team = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (new URL(r.url).pathname === "/cdn-cgi/access/certs" ? Response.json({ keys }) : new Response("", { status: 404 })) });
  const start = (dir: string, allowed: ReturnType<typeof ownerOnly>) => serve({ port: 0, hostname: "127.0.0.1", dir: join(tmp, dir), version: "test", statsKey: "stats-password", dashboard: { host: HOST, allowed } });
  srv = start("on", ownerOnly({ team: issuer(), audience: AUD, email: OWNER }));
  unset = start("unset", ownerOnly({ team: issuer(), audience: AUD }));
});
afterAll(async () => { void team.stop(true); await Promise.all([srv.stop(), unset.stop()]); });

const issuer = () => `http://127.0.0.1:${team.port}`;
const token = (o: { email?: string; aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT(o.email === "" ? {} : { email: o.email ?? OWNER }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.iss ?? issuer()).setAudience(o.aud ?? AUD).setIssuedAt().setExpirationTime(o.exp ?? "5m").sign(o.key ?? ours.privateKey);
const get = (path = "/", headers: Record<string, string> = {}, host = HOST, url = srv.url) => fetch(url + path, { headers: { ...headers, host }, redirect: "manual" });
const signedIn = async (o?: Parameters<typeof token>[0]) => ({ "cf-access-jwt-assertion": await token(o) });

describe("the owner's dashboard", () => {
  test("the owner sees it", async () => {
    const r = await get("/", await signedIn());
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await r.text()).toContain("Nobody used 404-agent this week");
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

  test("it's closed to everyone until all of Access is set up", async () => {
    expect((await get("/", await signedIn(), HOST, unset.url)).status).toBe(403);
  });

  test("signing in shows nothing extra on the server's other addresses", async () => {
    for (const host of ["mcp.example.test", "404-agent.example.workers.dev"]) {
      expect(await (await get("/", { ...(await signedIn()), accept: "text/html" }, host)).text()).not.toContain("this week");
      for (const path of ["/stats", "/stats.json"]) expect((await get(path, await signedIn(), host)).status).toBe(401);
    }
  });
});

test("the week's answer counts accounts, compares with the week before and knows the last call", async () => {
  const { Database } = await import("bun:sqlite");
  const { dashboardPage } = await import("../src/server/pages");
  const db = new Database(":memory:");
  const d = new Directory({ all: (q: string, ...p: Array<string | number | null>) => db.query(q).all(...p) as never[] });
  const now = Date.parse("2026-12-29T12:00:00Z"), DAY = 86_400_000;
  const used = (account: string, days: number, ok = true) => { d.created(account, now - 20 * DAY); d.called({ account, client: "<Claude>", tool: "status", ok, ms: 5 }, now - days * DAY); };
  used("e", 14); used("c", 13); used("a", 8); used("b", 6); used("a", 1, false); used("a", 0);
  const r = d.report(30, now), html = dashboardPage(r, "n");
  expect(r.totals).toMatchObject({ active7: 2, activeWeekBefore: 2, lastCallAt: now });
  expect(html).toContain("Yes. 2 accounts used 404-agent this week.");
  expect(html).toContain("Same as the week before. Last used just now.");
  expect(html).toContain("<b>3</b><span>tool calls this week");
  expect(html).toContain("<b>1</b><span>of those calls failed");
  expect(html).not.toContain("<Claude>");
});
