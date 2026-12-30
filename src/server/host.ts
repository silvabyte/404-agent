/** The same server on any computer with Bun: `404-agent serve`. Each account is one SQLite file under `dir`. */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, type Scope } from "effect";
import { attempt, type Problem, type WriteRefused } from "../errors";
import type { Gate } from "./access";
import { Account } from "./account";
import { Directory } from "./directory";
import { answer } from "./http";
import { serveMcp, type Running } from "./relay";
import { Accounts, Directories, fault, Limits, ServerFault, Settings, type AccountApi, type Asks, type DirectoryCalls, type UsageCalls, type Who } from "./services";
import { newId } from "./signing";
import type { LinkSocket, LinkState, Sql, SqlValue } from "./store";

export interface HostOptions {
  port: number;
  hostname: string;
  dir: string;
  version: string;
  publicUrl?: string;
  statsKey?: string;
  timing?: { ackMs: number; callMs: number };
  limits?: typeof LIMITS;
  dashboard?: { host: string; allowed: Gate };
}

export interface Host { url: string; statsKey: string }

const LIMITS = { accounts: 20, calls: 600 };

function sqlite(file: string): { sql: Sql; close: () => void } {
  const db = new Database(file, { create: true });
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  return { sql: { all: <T>(q: string, ...p: SqlValue[]) => db.query(q).all(...p) as T[] }, close: () => db.close() };
}

/** The stats password: given, or made once and kept beside the data. */
export function hostStatsKey(dir: string): string {
  const file = join(dir, "stats-key");
  if (!existsSync(file)) writeFileSync(file, newId() + "\n", { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

const ask = <A>(f: () => A): Effect.Effect<A, ServerFault> => Effect.try({ try: f, catch: fault });
/** A plain object's methods as Effects, looked up each time in case it was reopened. */
const asks = <T extends object>(real: () => T): Asks<T> =>
  new Proxy({}, { get: (_, method) => (...args: unknown[]) => ask(() => (real() as any)[method](...args)) }) as Asks<T>;

interface Open { account: Account; links: Set<LinkSocket>; close: () => void }

/** The accounts under `dir`, each opened the first time it's needed. */
class AccountFiles {
  private opened = new Map<string, Open>();
  constructor(private dir: string, private timing: HostOptions["timing"]) {}

  private file(id: string): string { return join(this.dir, `${id}.sqlite`); }

  open(id: string, create = false): Open {
    const have = this.opened.get(id);
    if (have) return have;
    // An account that doesn't exist gets an empty one in memory, which knows no keys.
    const real = create || existsSync(this.file(id));
    const { sql, close } = sqlite(real ? this.file(id) : ":memory:");
    const links = new Set<LinkSocket>();
    const a: Open = { links, close, account: new Account(sql, () => [...links], this.timing) };
    if (real) this.opened.set(id, a);
    return a;
  }

  destroy(id: string): void {
    const a = this.open(id);
    a.account.closeAll();
    a.close();
    this.opened.delete(id);
    for (const end of ["", "-wal", "-shm"]) rmSync(this.file(id) + end, { force: true });
  }

  close(): void { for (const a of this.opened.values()) a.close(); }

  api(id: string): AccountApi {
    const a = asks(() => this.open(id).account);
    return {
      addKey: a.addKey, authBearer: a.authBearer, describe: a.describe, revoke: a.revoke, allKeys: a.allKeys, movedTo: a.movedTo,
      absorb: a.absorb, moveTo: a.moveTo, putGrant: a.putGrant, takeGrant: a.takeGrant,
      create: () => ask(() => this.open(id, true).account.create(id)),
      authSigned: (r) => Effect.suspend(() => this.open(id).account.authSigned(r)),
      destroy: () => ask(() => this.destroy(id)),
    };
  }
}

/** At most so many a minute. */
function limiter(limits: typeof LIMITS) {
  const hits = new Map<string, { n: number; until: number }>();
  return (rule: keyof typeof LIMITS, key: string): boolean => {
    const now = Date.now(), k = `${rule}:${key}`;
    if (hits.size > 10_000) for (const [x, h] of hits) if (h.until < now) hits.delete(x);
    let h = hits.get(k);
    if (!h || h.until < now) hits.set(k, (h = { n: 0, until: now + 60_000 }));
    return ++h.n <= limits[rule];
  };
}

/** Run the server for as long as the scope lasts. */
export const serve = Effect.fnUntraced(function* (o: HostOptions): Effect.fn.Return<Host, Problem | WriteRefused, Scope.Scope> {
  const statsKey = yield* attempt(() => {
    mkdirSync(join(o.dir, "accounts"), { recursive: true, mode: 0o700 });
    return o.statsKey ?? hostStatsKey(o.dir);
  });
  const main = yield* Effect.acquireRelease(attempt(() => sqlite(join(o.dir, "directory.sqlite"))), (db) => Effect.sync(db.close));
  const directory = yield* attempt(() => new Directory(main.sql));
  const accounts = yield* Effect.acquireRelease(Effect.sync(() => new AccountFiles(join(o.dir, "accounts"), o.timing)), (a) => Effect.sync(() => a.close()));
  const allow = limiter(o.limits ?? LIMITS), running: Running = new Map();
  const counted: Asks<DirectoryCalls & UsageCalls> = asks(() => directory);

  type Data = { who: Who; link?: LinkSocket };
  let server: Bun.Server<Data>;
  const run = Effect.runPromiseWith(Context.make(Accounts, {
    get: (id) => accounts.api(id),
    mcp: (r, who) => Effect.suspend(() => serveMcp(accounts.open(who.account).account, r, who, {
      directory: counted, version: o.version, origin: o.publicUrl ?? new URL(r.url).origin, running,
      // The directory is right here, so there's nothing to wait for.
      later: Effect.ignore,
    })),
    connect: (r, who) => ask(() => (server.upgrade(r, { data: { who } }) ? undefined : new Response("This address is for the 404's computer.", { status: 426 }))),
  }).pipe(
    Context.add(Directories, counted),
    Context.add(Limits, { allow: (rule, key) => Effect.sync(() => allow(rule, key)) }),
    Context.add(Settings, { version: o.version, statsKey, dashboard: o.dashboard, publicUrl: o.publicUrl }),
  ));

  const start = () => Bun.serve<Data>({
    port: o.port,
    hostname: o.hostname,
    // Long listens are quiet for a while.
    idleTimeout: 120,
    fetch: (request, srv) => run(answer(request, srv.requestIP(request)?.address ?? "local")),
    websocket: {
      idleTimeout: 120,
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        const { who } = ws.data;
        const state: LinkState = { keyId: who.key.id, name: who.key.name, version: "", unit: { connected: false, firmware: "unknown" }, since: Date.now() };
        const link: LinkSocket = { state, send: (t) => void ws.send(t), close: (c, r) => ws.close(c, r) };
        ws.data.link = link;
        const at = accounts.open(who.account);
        at.links.add(link);
        at.account.opened(link);
      },
      message(ws, text) {
        if (text === "ping") return void ws.send("pong");
        const link = ws.data.link!, before = link.state.version;
        accounts.open(ws.data.who.account).account.message(link, String(text));
        if (link.state.version !== before) directory.linked(ws.data.who.account, link.state.version);
      },
      close(ws) {
        const at = accounts.open(ws.data.who.account);
        at.links.delete(ws.data.link!);
        at.account.closed(ws.data.link!);
      },
    },
  });
  server = yield* Effect.acquireRelease(attempt(start), (s) => {
    // Not awaited: in Bun 1.3 that promise can hang when a WebSocket was upgraded.
    void s.stop(true);
    return Effect.sleep(20);
  });
  return { url: `http://${o.hostname.includes(":") ? `[${o.hostname}]` : o.hostname}:${server.port}`, statsKey };
});
