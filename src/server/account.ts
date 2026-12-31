/**
 * One account: its keys (agents, browsers, computers), and the relay that carries tool calls to the computer
 * the 404 is plugged into. An account has no name, email or password. It's made the first time it's needed.
 *
 * Tool inputs and results pass through and are never stored.
 */
import { Data, Deferred, Effect } from "effect";
import { CLOSED, type FromComputer, type ToComputer, type ToolResult, type UnitState } from "./protocol";
import { newId, SIGNATURE_WINDOW_SECONDS, verify, type SignedRequest } from "./signing";
import type { LinkSocket, LinkState, Sql } from "./store";

export type KeyKind = "agent" | "browser" | "computer";
export interface KeyInfo { id: string; kind: KeyKind; name: string; createdAt: number; lastUsedAt: number | null }
/** `secret` is the SHA-256 of a bearer key, or a computer's public key. */
export interface KeyRow extends KeyInfo { secret: string }
export interface Grant { clientName: string; redirectUri: string; clientId: string; challenge: string }
/** `moved`: the account was joined into another one; ask there. */
export type Auth = { key: KeyInfo } | { moved: string } | null;

export interface Progress { progress: number; total?: number; message?: string }

/** No computer has joined the account yet. The server turns these three into instructions for the agent. */
export class Unlinked extends Data.TaggedError("Unlinked") {}
/** The computer is off, asleep or not running the link. */
export class Offline extends Data.TaggedError("Offline")<{ readonly computer: string }> {}
/** The call went out and no result will come back. */
export class Dropped extends Data.TaggedError("Dropped")<{ readonly message: string }> {}
export type CallFailure = Unlinked | Offline | Dropped;

/** A call on its way to a computer and back. */
interface Pending {
  socket: LinkSocket;
  answer: Deferred.Deferred<ToolResult, CallFailure>;
  /** The computer said it got the call. */
  ack: Deferred.Deferred<void>;
  onProgress?: (p: Progress) => void;
}

const MAX_KEYS = 200;
const GRANT_MS = 5 * 60_000;
const ACK_MS = 20_000;
const CALL_MS = 10 * 60_000;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS grants (hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL)",
];

const COLUMNS = "id, kind, name, secret, created_at AS createdAt, last_used_at AS lastUsedAt";
const withUnit = (s: LinkState, unit: UnitState): LinkState => ({ ...s, unit, pluggedAt: unit.connected ? s.pluggedAt ?? Date.now() : undefined });
const info = ({ secret: _s, ...k }: KeyRow): KeyInfo => k;

export class Account {
  private pending = new Map<string, Pending>();

  constructor(private sql: Sql, private sockets: () => LinkSocket[], private timing = { ackMs: ACK_MS, callMs: CALL_MS }) {}

  /** Reads never create anything, so guessing account ids costs no storage. */
  private exists(): boolean {
    return this.sql.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").length > 0;
  }

  private meta(key: string): string | null {
    return this.exists() ? this.sql.all<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)[0]?.value ?? null : null;
  }

  create(id: string): void {
    for (const s of SCHEMA) this.sql.all(s);
    this.sql.all("INSERT OR IGNORE INTO meta (key, value) VALUES ('id', ?)", id);
  }

  // ---------------------------------------------------------------- keys

  addKey(kind: KeyKind, name: string, secret: string): KeyInfo {
    if (!this.exists()) throw new Error("no such account");
    // Asked again because a deploy lost the first reply (retry.ts): the key is already here.
    const have = this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys WHERE secret = ?`, secret)[0];
    if (have) return info(have);
    if (this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM keys")[0]!.n >= MAX_KEYS) throw new Error("this account has too many keys. Remove some with 404-agent account remove NAME.");
    const row: KeyRow = { id: newId(), kind, name: name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60) || kind, secret, createdAt: Date.now(), lastUsedAt: null };
    this.insert(row);
    return info(row);
  }

  private insert(k: KeyRow) {
    this.sql.all("INSERT OR IGNORE INTO keys (id, kind, name, secret, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)", k.id, k.kind, k.name, k.secret, k.createdAt, k.lastUsedAt);
  }

  private used(k: KeyRow): Auth {
    const now = Date.now();
    if (!k.lastUsedAt || now - k.lastUsedAt > 60_000) this.sql.all("UPDATE keys SET last_used_at = ? WHERE id = ?", now, k.id);
    return { key: info(k) };
  }

  /** Check a bearer key by its hash. */
  authBearer(hash: string): Auth {
    if (!this.exists()) return null;
    const moved = this.meta("moved");
    if (moved) return { moved };
    const k = this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys WHERE secret = ? AND kind != 'computer'`, hash)[0];
    return k ? this.used(k) : null;
  }

  /** Check a computer's signature, its clock and that the nonce is new. */
  authSigned(r: SignedRequest): Effect.Effect<Auth> {
    return Effect.gen({ self: this }, function* () {
      if (!this.exists()) return null;
      const moved = this.meta("moved");
      if (moved) return { moved };
      if (Math.abs(Date.now() / 1000 - r.timestamp) > SIGNATURE_WINDOW_SECONDS) return null;
      const k = this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys WHERE id = ? AND kind = 'computer'`, r.keyId)[0];
      if (!k || !(yield* verify(k.secret, r.message, r.signature))) return null;
      // One step, so the same request sent twice at once can't pass twice.
      return yield* Effect.sync(() => {
        // Only recorded once the signature checks out, so nobody else can fill the table.
        this.sql.all("DELETE FROM nonces WHERE at < ?", Date.now() - 2 * SIGNATURE_WINDOW_SECONDS * 1000);
        if (this.sql.all("SELECT 1 FROM nonces WHERE nonce = ?", r.nonce).length) return null;
        this.sql.all("INSERT INTO nonces (nonce, at) VALUES (?, ?)", r.nonce, Date.now());
        return this.used(k);
      });
    });
  }

  describe(): { id: string; keys: KeyInfo[]; computers: Array<LinkState> } {
    return {
      id: this.meta("id") ?? "",
      keys: this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys ORDER BY created_at`).map(info),
      computers: this.sockets().map((s) => s.state),
    };
  }

  /** Remove keys by id or name. They stop working at once. */
  revoke(idOrName: string): KeyInfo[] {
    const rows = this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys WHERE id = ? OR lower(name) = lower(?)`, idOrName, idOrName);
    for (const k of rows) {
      this.sql.all("DELETE FROM keys WHERE id = ?", k.id);
      this.sql.all("DELETE FROM meta WHERE key IN (?, ?)", `app:${k.id}`, `at:${k.id}`);
      for (const s of this.sockets()) if (s.state.keyId === k.id) this.drop(s, CLOSED.revoked, "removed from the account");
    }
    return rows.map(info);
  }

  closeAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, new Dropped({ message: "This account was deleted." }));
    for (const s of this.sockets()) s.close(CLOSED.revoked, "the account is gone");
  }

  // ---------------------------------------------------------------- joining two accounts

  /** Every key, to hand to the account this one is joining. */
  allKeys(): KeyRow[] {
    return this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys`);
  }
  movedTo(): string | null { return this.meta("moved"); }
  absorb(keys: KeyRow[]): void {
    for (const k of keys) this.insert(k);
  }
  /** From here on, this account only points at `to`. Its agents keep their keys. */
  moveTo(to: string): void {
    this.sql.all("INSERT OR REPLACE INTO meta (key, value) VALUES ('moved', ?)", to);
    this.sql.all("DELETE FROM keys");
    // Its computers reconnect and land on the new account.
    for (const s of this.sockets()) this.drop(s, CLOSED.silent, "account joined another");
  }

  // ---------------------------------------------------------------- OAuth codes

  putGrant(hash: string, g: Grant): void {
    this.sql.all("DELETE FROM grants WHERE expires_at < ?", Date.now());
    this.sql.all("INSERT OR REPLACE INTO grants (hash, data, expires_at) VALUES (?, ?, ?)", hash, JSON.stringify(g), Date.now() + GRANT_MS);
  }
  /** Good once. */
  takeGrant(hash: string): Grant | null {
    if (!this.exists()) return null;
    const row = this.sql.all<{ data: string; expires_at: number }>("SELECT data, expires_at FROM grants WHERE hash = ?", hash)[0];
    this.sql.all("DELETE FROM grants WHERE hash = ?", hash);
    return row && row.expires_at > Date.now() ? (JSON.parse(row.data) as Grant) : null;
  }

  // ---------------------------------------------------------------- the relay

  /** The app a key was last used from ("claude-code"), as it named itself when it connected. */
  setApp(keyId: string, app: string): void {
    this.sql.all("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `app:${keyId}`, app);
  }
  app(keyId: string): string | null { return this.meta(`app:${keyId}`); }

  /** A computer dialled in. The same computer's older socket (a dropped connection) is closed. */
  opened(socket: LinkSocket): void {
    for (const s of this.sockets()) if (s !== socket && s.state.keyId === socket.state.keyId && s.state.since < socket.state.since) this.drop(s, CLOSED.replaced, "connected again");
  }

  /** Close a computer's socket from this end. Its calls end now: the close only comes back when the other end answers it, and a dropped connection never does. */
  private drop(socket: LinkSocket, code: number, why: string): void {
    this.closed(socket);
    socket.close(code, why);
  }

  closed(socket: LinkSocket): void {
    for (const [id, p] of [...this.pending]) if (p.socket.state.keyId === socket.state.keyId && p.socket.state.since === socket.state.since) this.settle(id, new Dropped({ message: "The computer with the 404 disconnected before it answered. Try again." }));
  }

  message(socket: LinkSocket, text: string): void {
    let m: FromComputer;
    try { m = JSON.parse(text) as FromComputer; } catch { return; }
    if (typeof m !== "object" || m === null) return;
    const p = "id" in m ? this.pending.get(m.id) : undefined;
    switch (m.type) {
      case "hello": socket.state = { ...withUnit(socket.state, m.unit), version: String(m.version).slice(0, 20) }; this.holds(socket.state); return;
      case "unit": socket.state = withUnit(socket.state, m.unit); this.holds(socket.state); return;
      case "ack": if (p) Deferred.doneUnsafe(p.ack, Effect.void); return;
      case "progress": p?.onProgress?.({ progress: m.progress, total: m.total, message: m.message }); return;
      case "result": if (p) Deferred.doneUnsafe(p.answer, Effect.succeed(m.result)); return;
      case "error": this.settle(m.id, new Dropped({ message: m.message })); return;
    }
  }

  /** Remember which computer had the 404 last: the one to turn on when none is linked. */
  private holds(s: LinkState): void {
    if (s.unit.connected && this.meta("holder") !== s.keyId) this.sql.all("INSERT OR REPLACE INTO meta (key, value) VALUES ('holder', ?)", s.keyId);
  }

  private settle(id: string, why: CallFailure) {
    const p = this.pending.get(id);
    if (p) Deferred.doneUnsafe(p.answer, Effect.fail(why));
  }

  /**
   * The computer to use: the one the 404 was plugged into last, else the last to connect. A laptop that was shut with the
   * 404 in it looks linked, 404 and all, for a while after the 404 has moved on.
   */
  computer(): LinkSocket | undefined {
    return [...this.sockets()].sort((a, b) => (b.state.pluggedAt ?? 0) - (a.state.pluggedAt ?? 0) || b.state.since - a.state.since)[0];
  }

  /** Remember that this agent used the 404 on `computer`. The answer says if it was on another one before. */
  usedOn(keyId: string, computer: LinkState): boolean {
    const was = this.meta(`at:${keyId}`);
    if (was !== computer.keyId) this.sql.all("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `at:${keyId}`, computer.keyId);
    return was !== null && was !== computer.keyId;
  }

  /** The account's other computers that aren't linked right now. */
  away(): string[] {
    const here = new Set(this.sockets().map((s) => s.state.keyId));
    return this.sql.all<KeyRow>(`SELECT ${COLUMNS} FROM keys WHERE kind = 'computer' ORDER BY last_used_at DESC`).filter((k) => !here.has(k.id)).map((k) => k.name);
  }

  wake(): void {
    this.post(this.computer(), { type: "wake" });
  }

  private post(s: LinkSocket | undefined, m: ToComputer): boolean {
    try { s?.send(JSON.stringify(m)); return !!s; } catch { return false; }
  }

  /** Run a tool on the linked computer. Interrupting it cancels the tool there. */
  call(name: string, args: Record<string, unknown>, onProgress?: (p: Progress) => void, from?: string): Effect.Effect<ToolResult, CallFailure> {
    return Effect.suspend((): Effect.Effect<ToolResult, CallFailure> => {
      const socket = this.computer();
      if (!socket) {
        const known = this.sql.all<{ name: string }>("SELECT name FROM keys WHERE kind = 'computer' ORDER BY id = ? DESC, last_used_at DESC LIMIT 1", this.meta("holder"))[0];
        return Effect.fail(known ? new Offline({ computer: known.name }) : new Unlinked());
      }
      const id = newId(), offline = new Offline({ computer: socket.state.name });
      const p: Pending = { socket, answer: Deferred.makeUnsafe(), ack: Deferred.makeUnsafe(), onProgress };
      const cancel = Effect.sync(() => { this.post(socket, { type: "cancel", id }); });
      // A socket can look open long after a laptop lid closed.
      const silence = Deferred.await(p.ack).pipe(
        Effect.timeoutOrElse({ duration: this.timing.ackMs, orElse: () => Effect.suspend(() => {
          // Closing the socket drops its calls. This one gets the better answer.
          this.pending.delete(id);
          socket.close(CLOSED.silent, "no answer");
          return Effect.fail(offline);
        }) }),
        Effect.andThen(Effect.never),
      );
      return Effect.suspend(() => {
        this.pending.set(id, p);
        return this.post(socket, { type: "call", id, name, args, from }) ? Effect.raceFirst(Deferred.await(p.answer), silence) : Effect.fail(offline);
      }).pipe(
        Effect.timeoutOrElse({ duration: this.timing.callMs, orElse: () => Effect.andThen(cancel, Effect.fail(new Dropped({ message: "The 404 took too long to answer. Try again." }))) }),
        Effect.onInterrupt(() => cancel),
        Effect.ensuring(Effect.sync(() => { this.pending.delete(id); })),
      );
    });
  }
}
