/**
 * Every route of the server. Runs the same on Cloudflare (worker.ts) and on any computer (host.ts, `404-agent serve`).
 *
 *   /mcp                       MCP, for agents (Authorization: Bearer <the agent's key>)
 *   /oauth/*, /.well-known/*   how an app gets a key with just the URL
 *   POST /v1/accounts          make an account for a new computer
 *   GET/DELETE /v1/account     what's on it / delete it
 *   POST /v1/keys              a key for one agent;  DELETE /v1/keys/:id-or-name
 *   POST /v1/codes             a one-time code to join this account from somewhere else
 *   POST /v1/link              use such a code from a computer
 *   GET /v1/computer           a computer's WebSocket
 *   /stats, /stats.json        usage (password: the server's STATS_KEY)
 *
 * The owner's dashboard has a hostname to itself (Backend.dashboard). None of the above is there, and it is nowhere else.
 */
import type { Gate } from "./access";
import type { Auth, Grant, KeyInfo, KeyKind, KeyRow } from "./account";
import type { Code, CodeMaker, Report } from "./directory";
import { pkceMatches, readAuthorize, redirectWith, register, resourceMetadata, serverMetadata } from "./oauth";
import { connectPage, dashboardPage, homePage, problemPage, statsPage } from "./pages";
import { bearerAccount, newBearer, newCode, newId, PUBLIC_KEY, readCode, readSigned, sha256, type SignedRequest } from "./signing";
import type { LinkState } from "./store";

type Later<T> = T | Promise<T>;

/** An Account, here or in its Durable Object. */
export interface AccountApi {
  create(id: string): Later<void>;
  addKey(kind: KeyKind, name: string, secret: string): Later<KeyInfo>;
  authBearer(hash: string): Later<Auth>;
  authSigned(r: SignedRequest): Later<Auth>;
  describe(): Later<{ id: string; keys: KeyInfo[]; computers: LinkState[] }>;
  revoke(idOrName: string): Later<KeyInfo[]>;
  allKeys(): Later<KeyRow[]>;
  movedTo(): Later<string | null>;
  absorb(keys: KeyRow[]): Later<void>;
  moveTo(to: string): Later<void>;
  putGrant(hash: string, g: Grant): Later<void>;
  takeGrant(hash: string): Later<Grant | null>;
  /** Close its sockets and erase it. */
  destroy(): Later<void>;
  mcp(request: Request, who: Who): Promise<Response>;
  /** Upgrade to a WebSocket. Undefined when the platform has already taken over the connection. */
  connect(request: Request, who: Who): Promise<Response | undefined>;
}

export interface DirectoryApi {
  putCode(hash: string, account: string, maker: CodeMaker): Later<void>;
  takeCode(hash: string): Later<Code | null>;
  created(account: string): Later<void>;
  removed(account: string): Later<void>;
  joined(from: string, to: string): Later<void>;
  report(days: number): Later<Report>;
}

export interface Who { account: string; key: KeyInfo }

export interface Backend {
  account(id: string): AccountApi;
  directory: DirectoryApi;
  /** False when `key` has done this too often. */
  allow(rule: "accounts" | "calls", key: string): Later<boolean>;
  version: string;
  statsKey?: string;
  dashboard?: { host: string; allowed: Gate };
  /** The public address, when the request doesn't show it (behind a proxy). */
  publicUrl?: string;
  ip: string;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "86400",
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...headers } });
const problem = (status: number, error: string, headers?: Record<string, string>) => json(status, { error }, headers);
const html = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: {
    "content-type": "text/html; charset=utf-8",
    // no-transform: Cloudflare shouldn't add its analytics script to these.
    "cache-control": "no-store, no-transform", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", ...headers,
  } });

const COOKIE = "agent404";
const BUSY = "Too many requests. Wait a minute and try again.";
const MAX_BODY = 64 * 1024;
const MAX_MCP_BODY = 4 * 1024 * 1024;

async function readBody(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  const text = await request.text();
  return text.length > max ? null : text;
}
function parse(text: string | null): Record<string, unknown> | null {
  try { const v = JSON.parse(text ?? ""); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** Ask an account, following it if it was joined into another. */
async function authenticate(b: Backend, account: string, ask: (a: AccountApi) => Later<Auth>): Promise<Who | null> {
  for (let hops = 0; hops < 20; hops++) {
    const r = await ask(b.account(account));
    if (!r) return null;
    if ("key" in r) return { account, key: r.key };
    account = r.moved;
  }
  return null;
}

async function whoIs(b: Backend, request: Request, body: string): Promise<Who | null> {
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (token) return byToken(b, token);
  const signed = await readSigned(header, request.method, request.url, body);
  return signed ? authenticate(b, signed.account, (a) => a.authSigned(signed)) : null;
}
async function byToken(b: Backend, token: string): Promise<Who | null> {
  const account = bearerAccount(token);
  if (!account) return null;
  const hash = await sha256(token);
  return authenticate(b, account, (a) => a.authBearer(hash));
}

/** Where an account is now, if it was joined into another a moment ago. */
async function current(b: Backend, account: string): Promise<string> {
  for (let hops = 0; hops < 20; hops++) {
    const to = await b.account(account).movedTo();
    if (!to) break;
    account = to;
  }
  return account;
}

async function newAccount(b: Backend): Promise<string> {
  const id = newId();
  await b.account(id).create(id);
  await b.directory.created(id);
  return id;
}

async function takeCode(b: Backend, text: unknown): Promise<Code | null> {
  const code = typeof text === "string" ? readCode(text) : null;
  return code ? b.directory.takeCode(await sha256(code)) : null;
}

/** For the server and for tool replies: a one-time code that joins `account`. */
export async function makeCode(b: Pick<Backend, "directory">, account: string, maker: CodeMaker): Promise<string> {
  const code = newCode();
  await b.directory.putCode(await sha256(code), account, maker);
  return code;
}

const USED_CODE = "That code is wrong or was already used. Codes work once, for 15 minutes.";

export async function handle(request: Request, b: Backend): Promise<Response | undefined> {
  const url = new URL(request.url);
  const origin = b.publicUrl?.replace(/\/$/, "") || url.origin;
  const path = url.pathname.replace(/(.)\/$/, "$1"), method = request.method;

  if (b.dashboard && url.hostname === b.dashboard.host) return dashboard(request, b, path, b.dashboard.allowed);
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path === "/") {
    if (method === "POST") return problem(404, `The MCP address is ${origin}/mcp`);
    return request.headers.get("accept")?.includes("text/html")
      ? html(200, homePage(origin))
      : json(200, { name: "404-agent", description: "Connects your AI to your SP-404MKII.", version: b.version, mcp: `${origin}/mcp`, links: { health: "/health", site: "https://404agent.dev", source: "https://github.com/silvabyte/404-agent" } });
  }
  if (path === "/health") return json(200, { ok: true, version: b.version });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });

  // Both forms: clients look for the metadata with and without the endpoint's path on the end.
  if (/^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(path)) return json(200, resourceMetadata(origin));
  if (/^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/mcp)?$/.test(path)) return json(200, serverMetadata(origin));

  if (path === "/mcp") return mcp(request, b, origin);
  if (path.startsWith("/oauth/")) return oauth(request, b, url, origin, path);
  if (path === "/stats" || path === "/stats.json") return stats(request, b, url, path);
  if (path.startsWith("/v1/")) return api(request, b, path);
  return problem(404, "Nothing here.");
}

async function mcp(request: Request, b: Backend, origin: string): Promise<Response> {
  const who = await whoIs(b, request, "");
  if (!who) {
    const bad = request.headers.has("authorization");
    return problem(401, bad ? "This key no longer works. Connect again." : "Connect first.", {
      "www-authenticate": `Bearer ${bad ? 'error="invalid_token", ' : ""}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  if (!(await b.allow("calls", who.key.id))) return problem(429, BUSY, { "retry-after": "60" });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_MCP_BODY) return problem(413, "Too big. Send files under 3 MB, or put the file on the computer and pass its path.");
  const r = await b.account(who.account).mcp(request, who);
  const headers = new Headers(r.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(r.body, { status: r.status, headers });
}

async function api(request: Request, b: Backend, path: string): Promise<Response | undefined> {
  const method = request.method;
  const text = method === "GET" ? "" : await readBody(request, MAX_BODY);
  if (text === null) return problem(413, "Too big.");
  const body = parse(text) ?? {};
  const name = typeof body.name === "string" ? body.name : "computer";

  if (path === "/v1/accounts" && method === "POST") {
    if (typeof body.publicKey !== "string" || !PUBLIC_KEY.test(body.publicKey)) return problem(400, "publicKey must be an Ed25519 public key, base64url.");
    if (!(await b.allow("accounts", b.ip))) return problem(429, BUSY, { "retry-after": "60" });
    const account = await newAccount(b);
    return json(201, { account, key: await b.account(account).addKey("computer", name, body.publicKey) });
  }

  if (path === "/v1/link" && method === "POST") {
    if (!(await b.allow("accounts", b.ip))) return problem(429, BUSY, { "retry-after": "60" });
    // Who's asking comes first, so a typo in a header doesn't burn the code.
    const me = request.headers.has("authorization") ? await whoIs(b, request, text) : null;
    if (request.headers.has("authorization") && me?.key.kind !== "computer") return problem(401, "This computer isn't on an account.");
    if (!me && (typeof body.publicKey !== "string" || !PUBLIC_KEY.test(body.publicKey))) return problem(400, "publicKey must be an Ed25519 public key, base64url.");
    const code = await takeCode(b, body.code);
    if (!code) return problem(404, USED_CODE);
    const other = await current(b, code.account);
    // A code an agent was given links the first computer. After that, only a computer on the account can let more in,
    // so an agent's key can't grow into a computer's.
    if (code.maker === "agent" && other !== me?.account && (await b.account(other).describe()).keys.some((k) => k.kind === "computer"))
      return problem(409, "That account already has a computer. Run 404-agent account code on it, and use that code here.");
    if (!me) return json(201, { account: other, key: await b.account(other).addKey("computer", name, body.publicKey as string) });
    // This computer already has an account: join the two, so the agents on both keep working.
    const keys = other === me.account ? [] : await b.account(other).allKeys();
    if (other !== me.account) {
      try {
        await b.account(me.account).absorb(keys);
        await b.account(other).moveTo(me.account);
        await b.directory.joined(other, me.account);
      } catch (e) {
        // Every step can run twice, so give the code back and the person can just try again.
        await b.directory.putCode(await sha256(readCode(String(body.code))!), other, code.maker);
        throw e;
      }
    }
    return json(200, { account: me.account, key: me.key, joined: keys.filter((k) => k.kind === "agent").map((k) => k.name) });
  }

  const who = await whoIs(b, request, text);
  if (!who) return problem(401, "This key no longer works.");
  // An agent's key plays the 404. Managing the account takes the computer's own.
  if (who.key.kind !== "computer") return problem(403, "Run this from the computer the 404 is plugged into.");
  const account = b.account(who.account);

  if (path === "/v1/computer" && method === "GET") return account.connect(request, who);
  if (path === "/v1/account" && method === "GET") return json(200, { ...(await account.describe()), me: who.key.id });
  if (path === "/v1/account" && method === "DELETE") {
    await account.destroy();
    await b.directory.removed(who.account);
    return json(200, { deleted: who.account });
  }
  if (path === "/v1/keys" && method === "POST") {
    const token = newBearer(who.account);
    return json(201, { token, key: await account.addKey("agent", name === "computer" ? "agent" : name, await sha256(token)) });
  }
  const key = /^\/v1\/keys\/([^/]+)$/.exec(path)?.[1];
  if (key && method === "DELETE") {
    const removed = await account.revoke(decodeURIComponent(key));
    return removed.length ? json(200, { removed }) : problem(404, "Nothing on this account has that name.");
  }
  if (path === "/v1/codes" && method === "POST") return json(201, { code: await makeCode(b, who.account, "computer"), minutes: 15 });
  return problem(404, "Nothing here.");
}

async function oauth(request: Request, b: Backend, url: URL, origin: string, path: string): Promise<Response> {
  const method = request.method;
  if (path === "/oauth/authorize" && method === "GET") return consent(request, b, url.searchParams);
  if (method !== "POST") return problem(405, "Use POST.");
  const text = await readBody(request, MAX_BODY);
  if (text === null) return problem(413, "Too big.");

  if (path === "/oauth/register") {
    const r = register(parse(text));
    return r
      ? json(201, { client_id: r.clientId, client_name: r.client.name, redirect_uris: r.client.redirectUris, grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" })
      : json(400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https, an app's own scheme, or http on localhost." });
  }

  const form = new URLSearchParams(text);
  if (path === "/oauth/authorize") {
    // Only our own page may press Connect. (The cookie is SameSite=Lax too.)
    if (request.headers.get("origin") !== origin) return html(403, problemPage("Start again from your AI app."));
    const ask = readAuthorize(form);
    if (typeof ask === "string") return html(400, problemPage(ask));
    if (!(await b.allow("accounts", b.ip))) return html(429, problemPage(BUSY));
    let account: string, cookie: string | null = null;
    const known = await browser(b, request);
    const typed = form.get("code")?.trim();
    if (typed) {
      const found = await takeCode(b, typed);
      // Codes for this page come from a computer. One an agent was given isn't the person's to type here.
      if (found?.maker !== "computer") return consent(request, b, form, USED_CODE);
      account = await current(b, found.account);
    } else account = known?.account ?? (await newAccount(b));
    if (known?.account !== account) {
      const token = newBearer(account);
      await b.account(account).addKey("browser", "Browser", await sha256(token));
      cookie = `${COOKIE}=${token}; Path=/oauth; Max-Age=31536000; HttpOnly; SameSite=Lax${origin.startsWith("https:") ? "; Secure" : ""}`;
    }
    const code = newBearer(account);
    await b.account(account).putGrant(await sha256(code), { clientName: ask.client.name, clientId: ask.clientId, redirectUri: ask.redirectUri, challenge: ask.challenge });
    return new Response(null, { status: 303, headers: { location: redirectWith(ask.redirectUri, { code, state: ask.state, iss: origin }), "cache-control": "no-store", "referrer-policy": "no-referrer", ...(cookie ? { "set-cookie": cookie } : {}) } });
  }

  if (path === "/oauth/token") {
    if (form.get("grant_type") !== "authorization_code") return json(400, { error: "unsupported_grant_type" });
    const code = form.get("code") ?? "", account = bearerAccount(code);
    const grant = account ? await b.account(account).takeGrant(await sha256(code)) : null;
    const redirect = form.get("redirect_uri");
    if (!account || !grant || grant.clientId !== form.get("client_id") || (redirect !== null && redirect !== grant.redirectUri) || !(await pkceMatches(form.get("code_verifier") ?? "", grant.challenge)))
      return json(400, { error: "invalid_grant", error_description: "That sign-in is over. Connect again." });
    const home = await current(b, account), token = newBearer(home);
    await b.account(home).addKey("agent", grant.clientName, await sha256(token));
    // No expiry: like CodeLoops keys, it works until it's removed.
    return json(200, { access_token: token, token_type: "Bearer" });
  }

  if (path === "/oauth/revoke") {
    const who = await byToken(b, form.get("token") ?? "");
    if (who) await b.account(who.account).revoke(who.key.id);
    return json(200, {});
  }
  return problem(404, "Nothing here.");
}

/** The account this browser connected with before. */
async function browser(b: Backend, request: Request): Promise<Who | null> {
  const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  const who = token ? await byToken(b, token) : null;
  return who?.key.kind === "browser" ? who : null;
}

async function consent(request: Request, b: Backend, q: URLSearchParams, trouble?: string): Promise<Response> {
  const ask = readAuthorize(q);
  if (typeof ask === "string") return html(400, problemPage(ask));
  const to = new URL(ask.redirectUri);
  const hidden: Record<string, string> = { response_type: "code", client_id: ask.clientId, redirect_uri: ask.redirectUri, code_challenge: ask.challenge, code_challenge_method: "S256" };
  if (ask.state !== null) hidden.state = ask.state;
  const goesTo = to.protocol === "http:" ? "the app on this computer" : to.host || to.protocol.replace(":", "");
  return html(trouble ? 400 : 200, connectPage({ app: ask.client.name, goesTo, hidden, known: !!(await browser(b, request)), problem: trouble }));
}

async function dashboard(request: Request, b: Backend, path: string, allowed: Gate): Promise<Response> {
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (!(await allowed(request))) return new Response("This page is private.\n", { status: 403, headers });
  if (path !== "/" || request.method !== "GET") return new Response("Nothing here.\n", { status: 404, headers });
  const nonce = newId();
  return html(200, dashboardPage(await b.directory.report(30), nonce), {
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  });
}

async function stats(request: Request, b: Backend, url: URL, path: string): Promise<Response> {
  let given = "";
  try { given = atob(/^Basic\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "").replace(/^[^:]*:/, ""); } catch {}
  // Hashes, so the comparison takes the same time however much of a guess is right.
  if (!b.statsKey || (await sha256(given)) !== (await sha256(b.statsKey))) {
    if (given && !(await b.allow("accounts", b.ip))) return problem(429, BUSY);
    return new Response("Usage stats need the server's stats key as the password.\n", { status: 401, headers: { "www-authenticate": 'Basic realm="404-agent usage", charset="UTF-8"', "cache-control": "no-store" } });
  }
  const days = Math.min(365, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 30)));
  const report = await b.directory.report(days);
  return path === "/stats" ? html(200, statsPage(report)) : json(200, report);
}
