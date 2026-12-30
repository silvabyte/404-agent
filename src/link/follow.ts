/**
 * `404-agent mcp` on a linked computer. The agent that starts it doesn't get this computer's USB port, but the account's
 * 404, wherever that is plugged in now. So an agent that's left open keeps working when the 404 moves to another computer,
 * and the link is the only program here that opens it.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Server } from "@modelcontextprotocol/server";
import { Effect, type Scope } from "effect";
import { messageOf } from "../errors";
import { guide } from "../mcp/guide";
import { relayServer } from "../server/mcp";
import type { ToolResult } from "../server/protocol";
import type { AccountError } from "./account";
import { marks } from "./mark";

export interface FollowOptions {
  server: string;
  version: string;
  /** This computer's agents' key. */
  token: Effect.Effect<string, AccountError>;
}

/** The server gives a tool 10 minutes, and says so itself when they're over. */
const CALL_MS = 11 * 60_000;

/** The server to hand to the agent. It answers the agent's first messages at once, whether or not the network is there. */
export const follow = Effect.fnUntraced(function* (o: FollowOptions): Effect.fn.Return<Server, never, Scope.Scope> {
  let remote: Promise<Client> | null = null;
  const connect = async () => {
    const token = await Effect.runPromise(o.token);
    const client = new Client({ name: server.getClientVersion()?.name ?? "404-agent mcp", version: o.version });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${o.server}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, ...marks() } } }));
    return client;
  };
  /** Connect if that hasn't worked yet: the network may not have been there. After that, every request stands on its own. */
  const ask = <A>(f: (c: Client) => Promise<A>) => Effect.tryPromise({
    try: async () => f(await (remote ??= connect().catch((e) => { remote = null; throw e; }))),
    catch: (e) => e,
  });
  const explain = (e: unknown): ToolResult => ({
    isError: true,
    content: [{ type: "text", text: (e as { status?: number }).status === 401
      ? "This computer's agents are no longer on the account. Run this on it: 404-agent link"
      : `Can't reach the 404 through ${o.server}: ${messageOf(e)}. Check this computer's internet connection, then try again.` }],
  });
  const server = relayServer({
    version: o.version,
    run: Effect.runPromise,
    guide: (uri) => ask((c) => c.readResource({ uri })).pipe(Effect.map((r) => (r.contents[0] as { text: string }).text), Effect.orElseSucceed(() => guide("unknown", uri) ?? "")),
    call: (name, args, { signal, onProgress }) => ask(async (c) => (await c.callTool({ name, arguments: args }, {
      signal, timeout: CALL_MS, ...(onProgress ? { onprogress: onProgress } : {}),
    })) as ToolResult).pipe(Effect.catch((e) => Effect.succeed(explain(e)))),
  });
  // Connecting tells the 404's computer to start listening to it.
  server.oninitialized = () => { Effect.runFork(Effect.ignore(ask(async () => {}))); };
  yield* Effect.addFinalizer(() => Effect.promise(async () => { await (await remote?.catch(() => null))?.close().catch(() => {}); }));
  return server;
});
