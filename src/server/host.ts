/** The same server on any computer with Bun: `404-agent serve`. Each account is one SQLite file under `dir`. */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Gate } from "./access";
import { Account } from "./account";
import { Directory } from "./directory";
import { handle, type AccountApi, type Who } from "./http";
import { serveMcp } from "./relay";
import { newId } from "./signing";
import type { LinkSocket, LinkState, Sql, SqlValue } from "./store";

export interface HostOptions { port: number; hostname: string; dir: string; version: string; publicUrl?: string; statsKey?: string; timing?: { ackMs: number; callMs: number }; limits?: typeof LIMITS; dashboard?: { host: string; allowed: Gate } }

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

export function serve(o: HostOptions) {
  mkdirSync(join(o.dir, "accounts"), { recursive: true, mode: 0o700 });
  const statsKey = o.statsKey ?? hostStatsKey(o.dir);
  const main = sqlite(join(o.dir, "directory.sqlite"));
  const directory = new Directory(main.sql);
  type Open = { account: Account; links: Set<LinkSocket>; close: () => void };
  const accounts = new Map<string, Open>();
  const fileOf = (id: string) => join(o.dir, "accounts", `${id}.sqlite`);

  const open = (id: string, create = false): Open => {
    const have = accounts.get(id);
    if (have) return have;
    // An account that doesn't exist gets an empty one in memory, which knows no keys.
    const real = create || existsSync(fileOf(id));
    const { sql, close } = sqlite(real ? fileOf(id) : ":memory:");
    const links = new Set<LinkSocket>();
    const a: Open = { links, close, account: new Account(sql, () => [...links], o.timing) };
    if (real) accounts.set(id, a);
    return a;
  };

  type Data = { who: Who; link?: LinkSocket };
  const hits = new Map<string, { n: number; until: number }>();
  const allow = (rule: keyof typeof LIMITS, key: string) => {
    const now = Date.now(), k = `${rule}:${key}`;
    if (hits.size > 10_000) for (const [x, h] of hits) if (h.until < now) hits.delete(x);
    let h = hits.get(k);
    if (!h || h.until < now) hits.set(k, (h = { n: 0, until: now + 60_000 }));
    return ++h.n <= limits[rule];
  };

  const running = new Map<string, AbortController>(), limits = o.limits ?? LIMITS;

  const server = Bun.serve<Data>({
    port: o.port,
    hostname: o.hostname,
    // Long listens are quiet for a while.
    idleTimeout: 120,
    async fetch(request, srv) {
      const api = (id: string): AccountApi => {
        const at = open(id), a = at.account;
        return {
          create: () => open(id, true).account.create(id),
          addKey: (kind, name, secret) => open(id).account.addKey(kind, name, secret),
          authBearer: (h) => a.authBearer(h),
          authSigned: (r) => a.authSigned(r),
          describe: () => a.describe(),
          revoke: (k) => a.revoke(k),
          allKeys: () => a.allKeys(),
          movedTo: () => a.movedTo(),
          absorb: (k) => a.absorb(k),
          moveTo: (to) => a.moveTo(to),
          putGrant: (h, g) => open(id).account.putGrant(h, g),
          takeGrant: (h) => a.takeGrant(h),
          destroy: () => {
            a.closeAll();
            at.close();
            accounts.delete(id);
            for (const end of ["", "-wal", "-shm"]) rmSync(fileOf(id) + end, { force: true });
          },
          mcp: (r, who) => serveMcp(a, r, who, { directory, version: o.version, origin: o.publicUrl ?? new URL(request.url).origin, later: (p) => void p.catch(() => {}), running }),
          connect: async (r, who) => (srv.upgrade(r, { data: { who } }) ? undefined : new Response("This address is for the 404's computer.", { status: 426 })),
        };
      };
      try {
        return await handle(request, { account: api, directory, allow, version: o.version, statsKey, dashboard: o.dashboard, publicUrl: o.publicUrl, ip: srv.requestIP(request)?.address ?? "local" });
      } catch (e) {
        console.error(e);
        return Response.json({ error: "Something broke on the server. Try again." }, { status: 500 });
      }
    },
    websocket: {
      idleTimeout: 120,
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        const { who } = ws.data;
        const state: LinkState = { keyId: who.key.id, name: who.key.name, version: "", unit: { connected: false, firmware: "unknown" }, since: Date.now() };
        const link: LinkSocket = { state, send: (t) => void ws.send(t), close: (c, r) => ws.close(c, r) };
        ws.data.link = link;
        const at = open(who.account);
        at.links.add(link);
        at.account.opened(link);
      },
      message(ws, text) {
        if (text === "ping") return void ws.send("pong");
        const link = ws.data.link!, before = link.state.version;
        open(ws.data.who.account).account.message(link, String(text));
        if (link.state.version !== before) directory.linked(ws.data.who.account, link.state.version);
      },
      close(ws) {
        const at = open(ws.data.who.account);
        at.links.delete(ws.data.link!);
        at.account.closed(ws.data.link!);
      },
    },
  });
  return {
    url: `http://${o.hostname.includes(":") ? `[${o.hostname}]` : o.hostname}:${server.port}`,
    statsKey,
    // Not awaited: in Bun 1.3 that promise can hang when a WebSocket was upgraded.
    stop: async () => { void server.stop(true); await Bun.sleep(20); for (const a of accounts.values()) a.close(); main.close(); },
  };
}
