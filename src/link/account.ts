/**
 * This computer's side of an account: its key, and the calls it makes to the server. The key is made here, and the private
 * half never leaves. One per server, in ~/.404-agent/account.json.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { Data, Effect } from "effect";
import { attempt, messageOf, problem, type Problem, type WriteRefused } from "../errors";
import type { KeyInfo } from "../server/account";
import { newKeyPair, sign, type Signer } from "../server/signing";
import type { LinkState } from "../server/store";
import { marks, testRun } from "./mark";

/** The server said no, or couldn't be reached (status 0). */
export class ServerProblem extends Data.TaggedError("ServerProblem")<{ readonly message: string; readonly status: number }> {}
export type AccountError = ServerProblem | Problem | WriteRefused;

export interface AccountInfo { id: string; me: string; keys: KeyInfo[]; computers: LinkState[] }
interface Joined { account: string; key: KeyInfo }

/** What's kept for each server. */
interface Kept extends Signer {
  /** Agents on this computer that start `404-agent mcp` go through the server (follow.ts). */
  follow?: boolean;
  /** The key those agents share, made when the first one needs it. */
  agent?: string;
}

/** The network or the server isn't there right now. It can be later. */
export const unreachable = (e: AccountError) => e._tag === "ServerProblem" && (e.status === 0 || e.status >= 500);

export class LocalAccount {
  constructor(readonly server: string, private file: string, private test = testRun()) {}

  private all(): Record<string, Kept> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  /** This computer's key on this server, if it has one. */
  readonly key: Effect.Effect<Kept | null, Problem | WriteRefused> = attempt(() => this.all()[this.server] ?? null);

  private save(key: Kept | null) {
    return attempt(() => {
      const all = this.all();
      if (key) all[this.server] = key;
      else delete all[this.server];
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    });
  }

  /** Ask the server, signed with this computer's key if it has one. */
  private request<T>(method: string, path: string, body?: unknown, signed = true): Effect.Effect<T, AccountError> {
    return Effect.gen({ self: this }, function* () {
      const url = this.server + path, text = body === undefined ? "" : JSON.stringify(body);
      const headers: Record<string, string> = { "content-type": "application/json", ...marks(this.test) };
      const key = signed ? yield* this.key : null;
      if (key) headers.authorization = yield* sign(key, method, url, text);
      const r = yield* Effect.tryPromise({
        try: (stop) => fetch(url, { method, headers, body: text || undefined, signal: AbortSignal.any([stop, AbortSignal.timeout(20_000)]) }),
        catch: (e) => new ServerProblem({ message: `can't reach ${this.server} (${messageOf(e)})`, status: 0 }),
      });
      const data = (yield* Effect.orElseSucceed(Effect.tryPromise(() => r.json()), () => ({}))) as T & { error?: string };
      if (!r.ok) return yield* new ServerProblem({ message: data.error ?? `${this.server} answered ${r.status}`, status: r.status });
      return data;
    });
  }

  /** Is this computer still on its account? */
  private known(): Effect.Effect<boolean, AccountError> {
    return this.info().pipe(
      Effect.as(true),
      Effect.catchTag("ServerProblem", (e) => (e.status === 401 ? Effect.succeed(false) : Effect.fail(e))),
    );
  }

  /** The account this computer is on, made now if there isn't one. */
  ensure(): Effect.Effect<{ created: boolean }, AccountError> {
    return Effect.gen({ self: this }, function* () {
      if (yield* this.key) {
        if (yield* this.known()) return { created: false };
        // Removed from the account, or the account was deleted: start again.
        // A wrong clock looks the same as a removed key. Don't throw a good key away for that.
        const now = yield* Effect.tryPromise({
          try: async (signal) => Date.parse((await fetch(this.server + "/health", { signal })).headers.get("date") ?? ""),
          catch: (e) => new ServerProblem({ message: messageOf(e), status: 0 }),
        });
        if (Math.abs(now - Date.now()) > 200_000) return yield* problem("this computer's clock is wrong. Set it, then try again.");
        yield* this.save(null);
      }
      yield* this.signUp("/v1/accounts");
      return { created: true };
    });
  }

  /** Make a key here, hand its public half to the server, and keep it. */
  private signUp(path: string, body: Record<string, unknown> = {}): Effect.Effect<void, AccountError> {
    return Effect.gen({ self: this }, function* () {
      const pair = yield* newKeyPair;
      const r = yield* this.request<Joined>("POST", path, { ...body, publicKey: pair.publicKey, name: hostname() }, false);
      yield* this.save({ account: r.account, keyId: r.key.id, privateKey: pair.privateKey });
    });
  }

  /** Use a code from an agent or another computer. Returns the agents that can now reach this 404. */
  join(code: string): Effect.Effect<string[], AccountError> {
    return Effect.gen({ self: this }, function* () {
      if (yield* this.key) {
        yield* this.ensure();
        return (yield* this.request<{ joined: string[] }>("POST", "/v1/link", { code })).joined;
      }
      yield* this.signUp("/v1/link", { code });
      return (yield* this.info()).keys.filter((k) => k.kind === "agent").map((k) => k.name);
    });
  }

  /** From here on, `404-agent mcp` on this computer uses the account's 404, wherever it's plugged in. */
  follow(): Effect.Effect<void, AccountError> {
    return Effect.flatMap(this.key, (key) => (key ? this.save({ ...key, follow: true, agent: undefined }) : problem("this computer has no account")));
  }
  /** Back to this computer's own USB. */
  unfollow(): Effect.Effect<void, AccountError> {
    return Effect.flatMap(this.key, (key) => (key?.follow ? this.save({ ...key, follow: undefined, agent: undefined }) : Effect.void));
  }
  /** The key for agents here that start `404-agent mcp`. */
  sharedAgentKey(): Effect.Effect<string, AccountError> {
    return Effect.gen({ self: this }, function* () {
      const have = (yield* this.key)?.agent;
      if (have) return have;
      const agent = yield* this.agentKey(`Agents on ${hostname()}`), key = yield* this.key;
      if (key) yield* this.save({ ...key, agent });
      return agent;
    });
  }

  info(): Effect.Effect<AccountInfo, AccountError> { return this.request("GET", "/v1/account"); }
  agentKey(name: string) { return Effect.map(this.request<{ token: string }>("POST", "/v1/keys", { name }), (r) => r.token); }
  code() { return Effect.map(this.request<{ code: string }>("POST", "/v1/codes"), (r) => r.code); }
  remove(name: string) { return Effect.map(this.request<{ removed: KeyInfo[] }>("DELETE", `/v1/keys/${encodeURIComponent(name)}`), (r) => r.removed); }
  destroy(): Effect.Effect<void, AccountError> { return Effect.andThen(this.request("DELETE", "/v1/account"), this.save(null)); }
}
