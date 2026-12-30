/**
 * What the routes (http.ts) need from whoever runs them. Cloudflare (worker.ts) and `404-agent serve` (host.ts) each
 * provide these, and everything else is shared.
 */
import { Context, Data, Effect } from "effect";
import { messageOf } from "../errors";
import type { Gate } from "./access";
import type { Auth, Grant, KeyInfo, KeyKind, KeyRow } from "./account";
import type { Call, Code, CodeMaker, Forget, Report, Rows } from "./directory";
import { newCode, sha256, type SignedRequest } from "./signing";
import type { LinkState } from "./store";

/** The server broke, not the request. People see a 500 with none of this in it. */
export class ServerFault extends Data.TaggedError("ServerFault")<{ readonly message: string; readonly cause: unknown }> {}
export const fault = (cause: unknown) => new ServerFault({ message: messageOf(cause), cause });

/** Each method of `T` (here, or on a Durable Object somewhere else) as an Effect. */
export type Asks<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Effect.Effect<Awaited<R>, ServerFault> : never };

type Later<T> = T | Promise<T>;
export interface Who { account: string; key: KeyInfo }

/** What an account does for the routes. */
export interface AccountCalls {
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
}
export type AccountApi = Asks<AccountCalls>;

/** What the directory does for the routes. */
export interface DirectoryCalls {
  putCode(hash: string, account: string, maker: CodeMaker): Later<void>;
  takeCode(hash: string): Later<Code | null>;
  created(account: string): Later<void>;
  removed(account: string): Later<void>;
  joined(from: string, to: string): Later<void>;
  report(days: number): Later<Report>;
  rows(): Later<Rows>;
  forget(what: Forget): Later<Rows>;
}
export type DirectoryApi = Asks<DirectoryCalls>;
/** What it does for an account's relay: count things. */
export interface UsageCalls {
  linked(account: string, version: string): Later<void>;
  connected(account: string, client: string): Later<void>;
  called(c: Call): Later<void>;
}

export class Accounts extends Context.Service<Accounts, {
  get(id: string): AccountApi;
  /** An MCP request from `who`, answered by their account. */
  mcp(request: Request, who: Who): Effect.Effect<Response, ServerFault>;
  /** Upgrade to a WebSocket. Undefined when the platform has already taken over the connection. */
  connect(request: Request, who: Who): Effect.Effect<Response | undefined, ServerFault>;
}>()("404-agent/server/Accounts") {}

export class Directories extends Context.Service<Directories, DirectoryApi>()("404-agent/server/Directories") {}

export class Limits extends Context.Service<Limits, {
  /** False when `key` has done this too often. */
  allow(rule: "accounts" | "calls", key: string): Effect.Effect<boolean, ServerFault>;
}>()("404-agent/server/Limits") {}

export class Settings extends Context.Service<Settings, {
  version: string;
  statsKey?: string;
  dashboard?: { host: string; allowed: Gate };
  /** The public address, when the request doesn't show it (behind a proxy). */
  publicUrl?: string;
}>()("404-agent/server/Settings") {}

/** For the server and for tool replies: a one-time code that joins `account`. */
export const makeCode = Effect.fnUntraced(function* (directory: Pick<DirectoryApi, "putCode">, account: string, maker: CodeMaker): Effect.fn.Return<string, ServerFault> {
  const code = newCode();
  yield* directory.putCode(yield* sha256(code), account, maker);
  return code;
});
