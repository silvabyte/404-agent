/**
 * What the server knows across accounts: one-time link codes, and usage counts. Usage is which tools ran, how often, and
 * from which AI app. Never what was in a call, and never an address, name or email.
 */
import { today, type Sql } from "./store";

/** Who asked for a code. An agent's only links the first computer (http.ts). */
export type CodeMaker = "agent" | "computer";
export interface Code { account: string; maker: CodeMaker }

export interface Call { account: string; client: string; tool: string; ok: boolean; ms: number }

export interface Report {
  generatedAt: string;
  totals: { accounts: number; linked: number; used: number; active7: number; active30: number; calls: number; activeWeekBefore: number; lastCallAt: number | null };
  /** Oldest first, one row per day, days with nothing included. */
  daily: Array<{ day: string; newAccounts: number; activeAccounts: number; connects: number; calls: number; errors: number }>;
  tools: Array<{ tool: string; calls: number; errors: number; accounts: number; avgMs: number }>;
  clients: Array<{ client: string; connects: number; calls: number; accounts: number }>;
  accounts: Array<{ id: string; createdAt: number; linkedAt: number | null; lastCallAt: number | null; version: string | null; calls: number }>;
}

/** The counts as they're stored. Not the link codes: those are keys. */
export interface Rows {
  accounts: Array<{ id: string; created_at: number; linked_at: number | null; last_call_at: number | null; version: string | null }>;
  usage: Array<{ day: string; account: string; client: string; tool: string; calls: number; errors: number; ms: number }>;
  connects: Array<{ day: string; account: string; client: string; count: number }>;
}
export type Forget = { app: string } | { account: string };

const CODE_MS = 15 * 60_000;
const DAY = 86_400_000;

export class Directory {
  constructor(private sql: Sql) {
    for (const s of [
      "CREATE TABLE IF NOT EXISTS link_codes (hash TEXT PRIMARY KEY, account TEXT NOT NULL, maker TEXT NOT NULL, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, linked_at INTEGER, last_call_at INTEGER, version TEXT)",
      "CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, account TEXT NOT NULL, client TEXT NOT NULL, tool TEXT NOT NULL, calls INTEGER NOT NULL, errors INTEGER NOT NULL, ms INTEGER NOT NULL, PRIMARY KEY (day, account, client, tool))",
      "CREATE TABLE IF NOT EXISTS connects (day TEXT NOT NULL, account TEXT NOT NULL, client TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, account, client))",
    ]) sql.all(s);
  }

  // ---------------------------------------------------------------- link codes

  putCode(hash: string, account: string, maker: CodeMaker): void {
    this.sql.all("DELETE FROM link_codes WHERE expires_at < ?", Date.now());
    // The newest few per account stay good, so asking twice doesn't break the first answer.
    this.sql.all("DELETE FROM link_codes WHERE account = ? AND hash NOT IN (SELECT hash FROM link_codes WHERE account = ? ORDER BY expires_at DESC LIMIT 9)", account, account);
    this.sql.all("INSERT OR REPLACE INTO link_codes (hash, account, maker, expires_at) VALUES (?, ?, ?, ?)", hash, account, maker, Date.now() + CODE_MS);
  }
  /** Good once. */
  takeCode(hash: string): Code | null {
    const row = this.sql.all<Code & { expires_at: number }>("SELECT account, maker, expires_at FROM link_codes WHERE hash = ?", hash)[0];
    this.sql.all("DELETE FROM link_codes WHERE hash = ?", hash);
    return row && row.expires_at > Date.now() ? { account: row.account, maker: row.maker } : null;
  }

  // ---------------------------------------------------------------- usage

  /** A call can finish after its account was deleted or joined into another. */
  private has(account: string): boolean { return this.sql.all("SELECT 1 FROM accounts WHERE id = ?", account).length > 0; }

  created(account: string, at = Date.now()): void {
    this.sql.all("INSERT OR IGNORE INTO accounts (id, created_at) VALUES (?, ?)", account, at);
  }
  linked(account: string, version: string, at = Date.now()): void {
    this.sql.all("UPDATE accounts SET linked_at = COALESCE(linked_at, ?), version = ? WHERE id = ?", at, version, account);
  }
  connected(account: string, client: string, at = Date.now()): void {
    // An app only gets here with a key that works, so the account is there. One made by a test counts from now on.
    this.created(account, at);
    this.sql.all("INSERT INTO connects (day, account, client, count) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1", today(at), account, client);
  }
  called(c: Call, at = Date.now()): void {
    if (!this.has(c.account)) return;
    this.sql.all("INSERT INTO usage (day, account, client, tool, calls, errors, ms) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors, ms = ms + excluded.ms",
      today(at), c.account, c.client, c.tool, c.ok ? 0 : 1, Math.round(c.ms));
    this.sql.all("UPDATE accounts SET last_call_at = ? WHERE id = ?", at, c.account);
  }

  /** A deleted account leaves nothing behind. */
  removed(account: string): void {
    for (const t of ["usage", "connects", "link_codes"]) this.sql.all(`DELETE FROM ${t} WHERE account = ?`, account);
    this.sql.all("DELETE FROM accounts WHERE id = ?", account);
  }

  /** Count two joined accounts as one. */
  joined(from: string, to: string): void {
    // A counted account that joins one made by a test is still counted.
    this.sql.all("INSERT OR IGNORE INTO accounts (id, created_at) SELECT ?, created_at FROM accounts WHERE id = ?", to, from);
    this.sql.all("INSERT INTO usage SELECT day, ?, client, tool, calls, errors, ms FROM usage WHERE account = ? ON CONFLICT DO UPDATE SET calls = calls + excluded.calls, errors = errors + excluded.errors, ms = ms + excluded.ms", to, from);
    this.sql.all("INSERT INTO connects SELECT day, ?, client, count FROM connects WHERE account = ? ON CONFLICT DO UPDATE SET count = count + excluded.count", to, from);
    this.sql.all("UPDATE accounts SET last_call_at = MAX(COALESCE(last_call_at, 0), COALESCE((SELECT last_call_at FROM accounts WHERE id = ?), 0)) WHERE id = ?", from, to);
    this.sql.all("UPDATE accounts SET last_call_at = NULL WHERE id = ? AND last_call_at = 0", to);
    this.removed(from);
  }

  // ---------------------------------------------------------------- the owner's cleaning up

  rows(): Rows {
    return {
      accounts: this.sql.all("SELECT id, created_at, linked_at, last_call_at, version FROM accounts ORDER BY created_at, id"),
      usage: this.sql.all("SELECT day, account, client, tool, calls, errors, ms FROM usage ORDER BY day, account, client, tool"),
      connects: this.sql.all("SELECT day, account, client, count FROM connects ORDER BY day, account, client"),
    };
  }

  /**
   * Stop counting what an app did, or a whole account. Only the counts: the account and its keys keep working. Returns
   * the rows that are gone.
   */
  forget(what: Forget): Rows {
    const [column, value] = "app" in what ? ["client", what.app] : ["account", what.account];
    const usage = this.sql.all<Rows["usage"][number]>(`DELETE FROM usage WHERE ${column} = ? RETURNING day, account, client, tool, calls, errors, ms`, value);
    const connects = this.sql.all<Rows["connects"][number]>(`DELETE FROM connects WHERE ${column} = ? RETURNING day, account, client, count`, value);
    const accounts = "account" in what ? this.sql.all<Rows["accounts"][number]>("DELETE FROM accounts WHERE id = ? RETURNING id, created_at, linked_at, last_call_at, version", value) : [];
    for (const id of new Set(usage.map((u) => u.account))) this.sql.all("UPDATE accounts SET last_call_at = NULL WHERE id = ? AND NOT EXISTS (SELECT 1 FROM usage WHERE account = accounts.id)", id);
    return { accounts, usage, connects };
  }

  report(days = 30, now = Date.now()): Report {
    const from = today(now - (days - 1) * DAY);
    const one = (q: string, ...p: Array<string | number>) => this.sql.all<{ n: number | null }>(q, ...p)[0]?.n ?? 0;
    const active = (n: number) => one("SELECT COUNT(DISTINCT account) AS n FROM usage WHERE day >= ?", today(now - (n - 1) * DAY));
    const byDay = <T extends { day: string }>(rows: T[]) => new Map(rows.map((r) => [r.day, r]));
    const usage = byDay(this.sql.all<{ day: string; active: number; calls: number; errors: number }>("SELECT day, COUNT(DISTINCT account) AS active, SUM(calls) AS calls, SUM(errors) AS errors FROM usage WHERE day >= ? GROUP BY day", from));
    const connects = byDay(this.sql.all<{ day: string; n: number }>("SELECT day, SUM(count) AS n FROM connects WHERE day >= ? GROUP BY day", from));
    const fresh = byDay(this.sql.all<{ day: string; n: number }>("SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM accounts WHERE created_at >= ? GROUP BY 1", Date.parse(from)));
    return {
      generatedAt: new Date(now).toISOString(),
      totals: {
        accounts: one("SELECT COUNT(*) AS n FROM accounts"),
        linked: one("SELECT COUNT(*) AS n FROM accounts WHERE linked_at IS NOT NULL"),
        used: one("SELECT COUNT(*) AS n FROM accounts WHERE last_call_at IS NOT NULL"),
        active7: active(7), active30: active(30),
        calls: one("SELECT SUM(calls) AS n FROM usage"),
        activeWeekBefore: one("SELECT COUNT(DISTINCT account) AS n FROM usage WHERE day >= ? AND day < ?", today(now - 13 * DAY), today(now - 6 * DAY)),
        lastCallAt: one("SELECT MAX(last_call_at) AS n FROM accounts") || null,
      },
      daily: Array.from({ length: days }, (_, i) => {
        const day = today(now - (days - 1 - i) * DAY), u = usage.get(day);
        return { day, newAccounts: fresh.get(day)?.n ?? 0, activeAccounts: u?.active ?? 0, connects: connects.get(day)?.n ?? 0, calls: u?.calls ?? 0, errors: u?.errors ?? 0 };
      }),
      tools: this.sql.all("SELECT tool, SUM(calls) AS calls, SUM(errors) AS errors, COUNT(DISTINCT account) AS accounts, SUM(ms) / SUM(calls) AS avgMs FROM usage WHERE day >= ? GROUP BY tool ORDER BY calls DESC, tool", from),
      clients: this.sql.all("SELECT client, SUM(connects) AS connects, SUM(calls) AS calls, COUNT(DISTINCT account) AS accounts FROM (SELECT client, account, count AS connects, 0 AS calls FROM connects WHERE day >= ? UNION ALL SELECT client, account, 0, calls FROM usage WHERE day >= ?) GROUP BY client ORDER BY calls DESC, connects DESC, client", from, from),
      accounts: this.sql.all("SELECT id, created_at AS createdAt, linked_at AS linkedAt, last_call_at AS lastCallAt, version, COALESCE((SELECT SUM(calls) FROM usage WHERE account = accounts.id), 0) AS calls FROM accounts ORDER BY COALESCE(last_call_at, created_at) DESC LIMIT 50"),
    };
  }
}
