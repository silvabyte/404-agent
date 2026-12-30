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
 *   GET /stats/export          every row behind it
 *   DELETE /stats.json         forget an app's or an account's counts (?app=NAME, ?account=ID); answers with the rows
 *
 * The owner's dashboard has a hostname to itself (Settings.dashboard). None of the above is there, and it is nowhere else.
 */
import { Cause, Effect } from "effect";
import type { Gate } from "./access";
import type { Auth } from "./account";
import type { Code } from "./directory";
import { pkceMatches, readAuthorize, redirectWith, register, resourceMetadata, serverMetadata } from "./oauth";
import { connectPage, dashboardPage, homePage, problemPage, statsPage } from "./pages";
import { isTest } from "./protocol";
import { Accounts, Directories, fault, Limits, makeCode, ServerFault, Settings, type AccountApi, type Who } from "./services";
import { bearerAccount, newBearer, newId, PUBLIC_KEY, readCode, readSigned, sha256 } from "./signing";

/** What a route runs on. */
type Needs = Accounts | Directories | Limits | Settings;
type Route<A = Response> = Effect.fn.Return<A, ServerFault, Needs>;
/** A request and the address it came from. */
interface Asked { request: Request; url: URL; origin: string; path: string; ip: string }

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

/** Null if it's over `max`. */
const readBody = (request: Request, max: number): Effect.Effect<string | null, ServerFault> =>
  Number(request.headers.get("content-length") ?? 0) > max
    ? Effect.succeed(null)
    : Effect.map(Effect.tryPromise({ try: () => request.text(), catch: fault }), (text) => (text.length > max ? null : text));
function parse(text: string | null): Record<string, unknown> | null {
  try { const v = JSON.parse(text ?? ""); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** Ask an account, following it if it was joined into another. */
const authenticate = Effect.fnUntraced(function* (account: string, ask: (a: AccountApi) => Effect.Effect<Auth, ServerFault>): Route<Who | null> {
  const accounts = yield* Accounts;
  for (let hops = 0; hops < 20; hops++) {
    const r = yield* ask(accounts.get(account));
    if (!r) return null;
    if ("key" in r) return { account, key: r.key };
    account = r.moved;
  }
  return null;
});

const byToken = Effect.fnUntraced(function* (token: string): Route<Who | null> {
  const account = bearerAccount(token);
  if (!account) return null;
  const hash = yield* sha256(token);
  return yield* authenticate(account, (a) => a.authBearer(hash));
});

const whoIs = Effect.fnUntraced(function* (request: Request, body: string): Route<Who | null> {
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (token) return yield* byToken(token);
  const signed = yield* readSigned(header, request.method, request.url, body);
  return signed ? yield* authenticate(signed.account, (a) => a.authSigned(signed)) : null;
});

/** Where an account is now, if it was joined into another a moment ago. */
const current = Effect.fnUntraced(function* (account: string): Route<string> {
  const accounts = yield* Accounts;
  for (let hops = 0; hops < 20; hops++) {
    const to = yield* accounts.get(account).movedTo();
    if (!to) break;
    account = to;
  }
  return account;
});

/** One made by a test isn't counted, until a real app connects to it. */
const newAccount = Effect.fnUntraced(function* (request: Request): Route<string> {
  const id = newId();
  yield* (yield* Accounts).get(id).create(id);
  if (!isTest(request)) yield* (yield* Directories).created(id);
  return id;
});

const takeCode = Effect.fnUntraced(function* (text: unknown): Route<Code | null> {
  const code = typeof text === "string" ? readCode(text) : null;
  return code ? yield* (yield* Directories).takeCode(yield* sha256(code)) : null;
});

const allow = (rule: "accounts" | "calls", key: string) => Effect.flatMap(Limits, (l) => l.allow(rule, key));

const USED_CODE = "That code is wrong or was already used. Codes work once, for 15 minutes.";

/** Answer a request. Undefined when a WebSocket took it over. */
export const answer = (request: Request, ip: string): Effect.Effect<Response | undefined, never, Needs> => handle(request, ip).pipe(
  Effect.catchCause((cause) => Effect.sync(() => {
    const e = Cause.squash(cause);
    console.error(e instanceof ServerFault ? e.cause : e);
    return Response.json({ error: "Something broke on the server. Try again." }, { status: 500 });
  })),
);

const handle = Effect.fnUntraced(function* (request: Request, ip: string): Route<Response | undefined> {
  const settings = yield* Settings;
  const url = new URL(request.url);
  const origin = settings.publicUrl?.replace(/\/$/, "") || url.origin;
  const path = url.pathname.replace(/(.)\/$/, "$1"), method = request.method;
  const asked: Asked = { request, url, origin, path, ip };

  if (settings.dashboard && url.hostname === settings.dashboard.host) return yield* dashboard(asked, settings.dashboard.allowed);
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path === "/") {
    if (method === "POST") return problem(404, `The MCP address is ${origin}/mcp`);
    return request.headers.get("accept")?.includes("text/html")
      ? html(200, homePage(origin))
      : json(200, { name: "404-agent", description: "Connects your AI to your SP-404MKII.", version: settings.version, mcp: `${origin}/mcp`, links: { health: "/health", site: "https://404agent.dev", source: "https://github.com/silvabyte/404-agent" } });
  }
  if (path === "/health") return json(200, { ok: true, version: settings.version });
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });

  // Both forms: clients look for the metadata with and without the endpoint's path on the end.
  if (/^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(path)) return json(200, resourceMetadata(origin));
  if (/^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/mcp)?$/.test(path)) return json(200, serverMetadata(origin));

  if (path === "/mcp") return yield* mcp(asked);
  if (path.startsWith("/oauth/")) return yield* oauth(asked);
  if (path === "/stats" || path === "/stats.json" || path === "/stats/export") return yield* stats(asked);
  if (path.startsWith("/v1/")) return yield* api(asked);
  return problem(404, "Nothing here.");
});

const mcp = Effect.fnUntraced(function* ({ request, origin }: Asked): Route {
  const who = yield* whoIs(request, "");
  if (!who) {
    const bad = request.headers.has("authorization");
    return problem(401, bad ? "This key no longer works. Connect again." : "Connect first.", {
      "www-authenticate": `Bearer ${bad ? 'error="invalid_token", ' : ""}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  if (!(yield* allow("calls", who.key.id))) return problem(429, BUSY, { "retry-after": "60" });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_MCP_BODY) return problem(413, "Too big. Send files under 3 MB, or put the file on the computer and pass its path.");
  const r = yield* (yield* Accounts).mcp(request, who);
  const headers = new Headers(r.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(r.body, { status: r.status, headers });
});

const api = Effect.fnUntraced(function* ({ request, path, ip }: Asked): Route<Response | undefined> {
  const accounts = yield* Accounts, directory = yield* Directories;
  const method = request.method;
  const text = method === "GET" ? "" : yield* readBody(request, MAX_BODY);
  if (text === null) return problem(413, "Too big.");
  const body = parse(text) ?? {};
  const name = typeof body.name === "string" ? body.name : "computer";

  if (path === "/v1/accounts" && method === "POST") {
    if (typeof body.publicKey !== "string" || !PUBLIC_KEY.test(body.publicKey)) return problem(400, "publicKey must be an Ed25519 public key, base64url.");
    if (!(yield* allow("accounts", ip))) return problem(429, BUSY, { "retry-after": "60" });
    const account = yield* newAccount(request);
    return json(201, { account, key: yield* accounts.get(account).addKey("computer", name, body.publicKey) });
  }

  if (path === "/v1/link" && method === "POST") {
    if (!(yield* allow("accounts", ip))) return problem(429, BUSY, { "retry-after": "60" });
    // Who's asking comes first, so a typo in a header doesn't burn the code.
    const me = request.headers.has("authorization") ? yield* whoIs(request, text) : null;
    if (request.headers.has("authorization") && me?.key.kind !== "computer") return problem(401, "This computer isn't on an account.");
    if (!me && (typeof body.publicKey !== "string" || !PUBLIC_KEY.test(body.publicKey))) return problem(400, "publicKey must be an Ed25519 public key, base64url.");
    const code = yield* takeCode(body.code);
    if (!code) return problem(404, USED_CODE);
    const other = yield* current(code.account);
    // A code an agent was given links the first computer. After that, only a computer on the account can let more in,
    // so an agent's key can't grow into a computer's.
    if (code.maker === "agent" && other !== me?.account && (yield* accounts.get(other).describe()).keys.some((k) => k.kind === "computer"))
      return problem(409, "That account already has a computer. Run 404-agent account code on it, and use that code here.");
    if (!me) return json(201, { account: other, key: yield* accounts.get(other).addKey("computer", name, body.publicKey as string) });
    // This computer already has an account: join the two, so the agents on both keep working.
    const keys = other === me.account ? [] : yield* accounts.get(other).allKeys();
    if (other !== me.account) {
      const hash = yield* sha256(readCode(String(body.code))!);
      yield* accounts.get(me.account).absorb(keys).pipe(
        Effect.andThen(accounts.get(other).moveTo(me.account)),
        Effect.andThen(directory.joined(other, me.account)),
        // Every step can run twice, so give the code back and the person can just try again.
        Effect.onError(() => Effect.ignore(directory.putCode(hash, other, code.maker))),
      );
    }
    return json(200, { account: me.account, key: me.key, joined: keys.filter((k) => k.kind === "agent").map((k) => k.name) });
  }

  const who = yield* whoIs(request, text);
  if (!who) return problem(401, "This key no longer works.");
  // An agent's key plays the 404. Managing the account takes the computer's own.
  if (who.key.kind !== "computer") return problem(403, "Run this from the computer the 404 is plugged into.");
  const account = accounts.get(who.account);

  if (path === "/v1/computer" && method === "GET") return yield* accounts.connect(request, who);
  if (path === "/v1/account" && method === "GET") return json(200, { ...(yield* account.describe()), me: who.key.id });
  if (path === "/v1/account" && method === "DELETE") {
    yield* account.destroy();
    yield* directory.removed(who.account);
    return json(200, { deleted: who.account });
  }
  if (path === "/v1/keys" && method === "POST") {
    const token = newBearer(who.account);
    return json(201, { token, key: yield* account.addKey("agent", name === "computer" ? "agent" : name, yield* sha256(token)) });
  }
  const key = /^\/v1\/keys\/([^/]+)$/.exec(path)?.[1];
  if (key && method === "DELETE") {
    const removed = yield* account.revoke(decodeURIComponent(key));
    return removed.length ? json(200, { removed }) : problem(404, "Nothing on this account has that name.");
  }
  if (path === "/v1/codes" && method === "POST") return json(201, { code: yield* makeCode(directory, who.account, "computer"), minutes: 15 });
  return problem(404, "Nothing here.");
});

const oauth = Effect.fnUntraced(function* ({ request, url, origin, path, ip }: Asked): Route {
  const accounts = yield* Accounts;
  const method = request.method;
  if (path === "/oauth/authorize" && method === "GET") return yield* consent(request, url.searchParams);
  if (method !== "POST") return problem(405, "Use POST.");
  const text = yield* readBody(request, MAX_BODY);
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
    if (!(yield* allow("accounts", ip))) return html(429, problemPage(BUSY));
    let account: string, cookie: string | null = null;
    const known = yield* browser(request);
    const typed = form.get("code")?.trim();
    if (typed) {
      const found = yield* takeCode(typed);
      // Codes for this page come from a computer. One an agent was given isn't the person's to type here.
      if (found?.maker !== "computer") return yield* consent(request, form, USED_CODE);
      account = yield* current(found.account);
    } else account = known?.account ?? (yield* newAccount(request));
    if (known?.account !== account) {
      const token = newBearer(account);
      yield* accounts.get(account).addKey("browser", "Browser", yield* sha256(token));
      cookie = `${COOKIE}=${token}; Path=/oauth; Max-Age=31536000; HttpOnly; SameSite=Lax${origin.startsWith("https:") ? "; Secure" : ""}`;
    }
    const code = newBearer(account);
    yield* accounts.get(account).putGrant(yield* sha256(code), { clientName: ask.client.name, clientId: ask.clientId, redirectUri: ask.redirectUri, challenge: ask.challenge });
    return new Response(null, { status: 303, headers: { location: redirectWith(ask.redirectUri, { code, state: ask.state, iss: origin }), "cache-control": "no-store", "referrer-policy": "no-referrer", ...(cookie ? { "set-cookie": cookie } : {}) } });
  }

  if (path === "/oauth/token") {
    if (form.get("grant_type") !== "authorization_code") return json(400, { error: "unsupported_grant_type" });
    const code = form.get("code") ?? "", account = bearerAccount(code);
    const grant = account ? yield* accounts.get(account).takeGrant(yield* sha256(code)) : null;
    const redirect = form.get("redirect_uri");
    if (!account || !grant || grant.clientId !== form.get("client_id") || (redirect !== null && redirect !== grant.redirectUri) || !(yield* pkceMatches(form.get("code_verifier") ?? "", grant.challenge)))
      return json(400, { error: "invalid_grant", error_description: "That sign-in is over. Connect again." });
    const home = yield* current(account), token = newBearer(home);
    yield* accounts.get(home).addKey("agent", grant.clientName, yield* sha256(token));
    // No expiry: like CodeLoops keys, it works until it's removed.
    return json(200, { access_token: token, token_type: "Bearer" });
  }

  if (path === "/oauth/revoke") {
    const who = yield* byToken(form.get("token") ?? "");
    if (who) yield* accounts.get(who.account).revoke(who.key.id);
    return json(200, {});
  }
  return problem(404, "Nothing here.");
});

/** The account this browser connected with before. */
const browser = Effect.fnUntraced(function* (request: Request): Route<Who | null> {
  const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  const who = token ? yield* byToken(token) : null;
  return who?.key.kind === "browser" ? who : null;
});

const consent = Effect.fnUntraced(function* (request: Request, q: URLSearchParams, trouble?: string): Route {
  const ask = readAuthorize(q);
  if (typeof ask === "string") return html(400, problemPage(ask));
  const to = new URL(ask.redirectUri);
  const hidden: Record<string, string> = { response_type: "code", client_id: ask.clientId, redirect_uri: ask.redirectUri, code_challenge: ask.challenge, code_challenge_method: "S256" };
  if (ask.state !== null) hidden.state = ask.state;
  const goesTo = to.protocol === "http:" ? "the app on this computer" : to.host || to.protocol.replace(":", "");
  return html(trouble ? 400 : 200, connectPage({ app: ask.client.name, goesTo, hidden, known: !!(yield* browser(request)), problem: trouble }));
});

const dashboard = Effect.fnUntraced(function* ({ request, path }: Asked, allowed: Gate): Route {
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (!(yield* allowed(request))) return new Response("This page is private.\n", { status: 403, headers });
  if (path !== "/" || request.method !== "GET") return new Response("Nothing here.\n", { status: 404, headers });
  const nonce = newId();
  return html(200, dashboardPage(yield* (yield* Directories).report(30), nonce), {
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  });
});

const stats = Effect.fnUntraced(function* ({ request, url, path, ip }: Asked): Route {
  const { statsKey } = yield* Settings, directory = yield* Directories;
  let given = "";
  try { given = atob(/^Basic\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "").replace(/^[^:]*:/, ""); } catch {}
  // Hashes, so the comparison takes the same time however much of a guess is right.
  if (!statsKey || (yield* sha256(given)) !== (yield* sha256(statsKey))) {
    if (given && !(yield* allow("accounts", ip))) return problem(429, BUSY);
    return new Response("Usage stats need the server's stats key as the password.\n", { status: 401, headers: { "www-authenticate": 'Basic realm="404-agent usage", charset="UTF-8"', "cache-control": "no-store" } });
  }
  if (request.method === "DELETE") {
    // Only with DELETE: another site can't make a browser that remembers the password send one.
    if (path !== "/stats.json") return problem(404, "Nothing here.");
    const app = url.searchParams.get("app"), account = url.searchParams.get("account");
    // Exactly one, so a typo can't take more than was meant.
    if (!app === !account) return problem(400, "Say what to forget: ?app=NAME or ?account=ID.");
    return json(200, yield* directory.forget(app ? { app } : { account: account! }));
  }
  if (path === "/stats/export") return json(200, yield* directory.rows());
  const days = Math.min(365, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 30)));
  const report = yield* directory.report(days);
  return path === "/stats" ? html(200, statsPage(report)) : json(200, report);
});
