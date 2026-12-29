/**
 * The server on Cloudflare: a Worker, one Durable Object per account (its keys, and its computer's sleeping
 * WebSocket), and one for the directory (link codes and usage). Deploy: server/README.md.
 */
import { DurableObject, type CfSocket, type DurableObjectState } from "cloudflare:workers";
import pkg from "../../package.json" with { type: "json" };
import { ownerOnly, type Gate } from "./access";
import { Account, type Auth, type Grant, type KeyInfo, type KeyKind, type KeyRow } from "./account";
import { Directory, type Call, type Code, type CodeMaker, type Report } from "./directory";
import { handle, type AccountApi, type Who } from "./http";
import { serveMcp, type RelayDirectory } from "./relay";
import { retrying } from "./retry";
import type { SignedRequest } from "./signing";
import type { LinkSocket, LinkState, Sql, SqlValue } from "./store";

interface Namespace { idFromName(name: string): unknown; get(id: unknown): unknown }
interface RateLimit { limit(o: { key: string }): Promise<{ success: boolean }> }
interface Env {
  ACCOUNTS: Namespace;
  DIRECTORY: Namespace;
  /** New accounts and typed codes, per address. */
  LIMIT_ACCOUNTS: RateLimit;
  /** MCP requests, per key. */
  LIMIT_CALLS: RateLimit;
  STATS_KEY?: string;
  PUBLIC_URL?: string;
  /** The owner's dashboard: its hostname, and who Cloudflare Access must say is asking. */
  DASHBOARD_HOST?: string;
  ACCESS_TEAM?: string;
  ACCESS_AUD?: string;
  OWNER_EMAIL?: string;
}

const sqlOf = (ctx: DurableObjectState): Sql => ({ all: <T>(q: string, ...p: SqlValue[]) => ctx.storage.sql.exec(q, ...p).toArray() as T[] });
const directoryOf = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")) as RelayDirectory & { linked(account: string, version: string): Promise<void> };

const WHO = "x-404-who", ORIGIN = "x-404-origin";
const OPEN = 1;
/** A signature is good once, so a second try would be refused as a replay. */
const SIGNED = new Set(["authSigned"]);

export class AccountObject extends DurableObject<Env> {
  private account: Account;
  private running = new Map<string, AbortController>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.account = new Account(sqlOf(ctx), () => ctx.getWebSockets().filter((ws) => ws.readyState === OPEN).map((ws) => this.link(ws)));
    // Answered without waking the object, so an idle computer costs nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private link(ws: CfSocket): LinkSocket {
    return {
      get state() { return ws.deserializeAttachment() as LinkState; },
      set state(s: LinkState) { ws.serializeAttachment(s); },
      send: (t) => ws.send(t),
      close: (code, reason) => ws.close(code, reason),
    };
  }

  create(id: string): void { this.account.create(id); }
  addKey(kind: KeyKind, name: string, secret: string): KeyInfo { return this.account.addKey(kind, name, secret); }
  authBearer(hash: string): Auth { return this.account.authBearer(hash); }
  authSigned(r: SignedRequest): Promise<Auth> { return this.account.authSigned(r); }
  describe() { return this.account.describe(); }
  revoke(idOrName: string): KeyInfo[] { return this.account.revoke(idOrName); }
  allKeys(): KeyRow[] { return this.account.allKeys(); }
  movedTo(): string | null { return this.account.movedTo(); }
  absorb(keys: KeyRow[]): void { this.account.absorb(keys); }
  moveTo(to: string): void { this.account.moveTo(to); }
  putGrant(hash: string, g: Grant): void { this.account.putGrant(hash, g); }
  takeGrant(hash: string): Grant | null { return this.account.takeGrant(hash); }
  async destroy(): Promise<void> {
    this.account.closeAll();
    await this.ctx.storage.deleteAll();
  }

  /** Only the Worker below can reach this, after it checked the key. */
  async fetch(request: Request): Promise<Response> {
    const who = JSON.parse(request.headers.get(WHO)!) as Who;
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      const link = this.link(pair[1]);
      link.state = { keyId: who.key.id, name: who.key.name, version: "", unit: { connected: false, firmware: "unknown" }, since: Date.now() };
      this.account.opened(link);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    return serveMcp(this.account, request, who, { directory: directoryOf(this.env), version: pkg.version, origin: request.headers.get(ORIGIN)!, later: (p) => this.ctx.waitUntil(p), running: this.running });
  }

  async webSocketMessage(ws: CfSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string") return;
    const link = this.link(ws), before = link.state.version;
    this.account.message(link, data);
    if (link.state.version !== before) await directoryOf(this.env).linked(this.account.describe().id, link.state.version);
  }
  webSocketClose(ws: CfSocket): void { this.account.closed(this.link(ws)); }
  webSocketError(ws: CfSocket): void { this.account.closed(this.link(ws)); }
}

export class DirectoryObject extends DurableObject<Env> implements RelayDirectory {
  private directory: Directory;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.directory = new Directory(sqlOf(ctx));
  }
  putCode(hash: string, account: string, maker: CodeMaker): void { this.directory.putCode(hash, account, maker); }
  takeCode(hash: string): Code | null { return this.directory.takeCode(hash); }
  created(account: string): void { this.directory.created(account); }
  removed(account: string): void { this.directory.removed(account); }
  joined(from: string, to: string): void { this.directory.joined(from, to); }
  linked(account: string, version: string): void { this.directory.linked(account, version); }
  connected(account: string, client: string): void { this.directory.connected(account, client); }
  called(c: Call): void { this.directory.called(c); }
  report(days: number): Report { return this.directory.report(days); }
}

/** Kept between requests, so Access's public keys are fetched now and then instead of every time. */
let gate: Gate | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = env.PUBLIC_URL?.replace(/\/$/, "") || new URL(request.url).origin;
    const pass = (r: Request, who: Who) => {
      const headers = new Headers(r.headers);
      headers.set(WHO, JSON.stringify(who).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
      headers.set(ORIGIN, origin);
      // The account has no use for the key itself.
      headers.delete("authorization");
      return new Request(r, { headers });
    };
    try {
      return (await handle(request, {
        account: (id) => {
          type Stub = Omit<AccountApi, "mcp" | "connect"> & { fetch(r: Request): Promise<Response> };
          const stub = () => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id)) as Stub;
          const calls = retrying(stub, SIGNED);
          const forward = (r: Request, who: Who) => stub().fetch(pass(r, who));
          return new Proxy(calls, { get: (t, k) => (k === "mcp" || k === "connect" ? forward : (t as any)[k]) }) as unknown as AccountApi;
        },
        directory: retrying(() => directoryOf(env)),
        allow: async (rule, key) => (await (rule === "accounts" ? env.LIMIT_ACCOUNTS : env.LIMIT_CALLS).limit({ key })).success,
        version: pkg.version,
        statsKey: env.STATS_KEY,
        dashboard: env.DASHBOARD_HOST ? { host: env.DASHBOARD_HOST, allowed: (gate ??= ownerOnly({ team: env.ACCESS_TEAM, audience: env.ACCESS_AUD, email: env.OWNER_EMAIL })) } : undefined,
        publicUrl: env.PUBLIC_URL,
        ip: request.headers.get("cf-connecting-ip") ?? "local",
      }))!;
    } catch (e) {
      console.error(e);
      return new Response(JSON.stringify({ error: "Something broke on the server. Try again." }), { status: 500, headers: { "content-type": "application/json" } });
    }
  },
};
