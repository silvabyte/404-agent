/**
 * The server on Cloudflare: a Worker, one Durable Object per account (its keys, and its computer's sleeping
 * WebSocket), and one for the directory (link codes and usage). Deploy: server/README.md.
 */
import { DurableObject, type CfSocket, type DurableObjectState } from "cloudflare:workers";
import { Context, Effect, Scheduler } from "effect";
import pkg from "../../package.json" with { type: "json" };
import { ownerOnly, type Gate } from "./access";
import { Account, type Auth, type Grant, type KeyInfo, type KeyKind, type KeyRow } from "./account";
import { Directory, type Call, type Code, type CodeMaker, type Forget, type Report, type Rows } from "./directory";
import { answer } from "./http";
import { serveMcp, type Running } from "./relay";
import { retrying } from "./retry";
import { Accounts, Directories, fault, Limits, Settings, type AccountCalls, type DirectoryCalls, type UsageCalls, type Who } from "./services";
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
const directoryOf = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")) as DirectoryCalls & UsageCalls;

/**
 * Workers can drop a timer when the request that set it ends, and Effect's usual scheduler yields on timers. Yielding
 * on microtasks instead keeps every request's work in that request.
 */
const runtime = Context.make(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"));
const run = Effect.runPromiseWith(runtime);

const WHO = "x-404-who", ORIGIN = "x-404-origin";
const OPEN = 1;
/** A signature is good once, so a second try would be refused as a replay. */
const SIGNED = new Set(["authSigned"]);
/** A second try would find nothing left, and say so instead of giving back the rows. */
const FORGOTTEN = new Set(["forget"]);

export class AccountObject extends DurableObject<Env> {
  private account: Account;
  private running: Running = new Map();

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
  authSigned(r: SignedRequest): Promise<Auth> { return run(this.account.authSigned(r)); }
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
    return run(serveMcp(this.account, request, who, {
      // Counting twice is worse than missing one, so these aren't asked again.
      directory: retrying(() => directoryOf(this.env), { once: "all" }),
      version: pkg.version, origin: request.headers.get(ORIGIN)!, running: this.running,
      later: (e) => Effect.sync(() => this.ctx.waitUntil(run(e))),
    }));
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

export class DirectoryObject extends DurableObject<Env> implements DirectoryCalls, UsageCalls {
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
  rows(): Rows { return this.directory.rows(); }
  forget(what: Forget): Rows { return this.directory.forget(what); }
}

/** Kept between requests, so Access's public keys are fetched now and then instead of every time. */
let gate: Gate | undefined;

const services = (env: Env) => {
  const stub = (id: string) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName(id));
  /** Hand a request to the account's object, with who it's from in place of the key it came with. */
  const forward = (r: Request, who: Who) => Effect.tryPromise({
    try: () => {
      const headers = new Headers(r.headers);
      headers.set(WHO, JSON.stringify(who).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
      headers.set(ORIGIN, env.PUBLIC_URL?.replace(/\/$/, "") || new URL(r.url).origin);
      headers.delete("authorization");
      return (stub(who.account) as { fetch(r: Request): Promise<Response> }).fetch(new Request(r, { headers }));
    },
    catch: fault,
  });
  return runtime.pipe(
    Context.add(Accounts, { get: (id) => retrying(() => stub(id) as AccountCalls, { once: SIGNED }), mcp: forward, connect: forward }),
    Context.add(Directories, retrying(() => directoryOf(env) as DirectoryCalls, { once: FORGOTTEN })),
    Context.add(Limits, {
      allow: (rule, key) => Effect.tryPromise({ try: async () => (await (rule === "accounts" ? env.LIMIT_ACCOUNTS : env.LIMIT_CALLS).limit({ key })).success, catch: fault }),
    }),
    Context.add(Settings, {
      version: pkg.version,
      statsKey: env.STATS_KEY,
      dashboard: env.DASHBOARD_HOST ? { host: env.DASHBOARD_HOST, allowed: (gate ??= ownerOnly({ team: env.ACCESS_TEAM, audience: env.ACCESS_AUD, email: env.OWNER_EMAIL })) } : undefined,
      publicUrl: env.PUBLIC_URL,
    }),
  );
};

export default {
  fetch: async (request: Request, env: Env): Promise<Response> =>
    (await Effect.runPromiseWith(services(env))(answer(request, request.headers.get("cf-connecting-ip") ?? "local")))!,
};
