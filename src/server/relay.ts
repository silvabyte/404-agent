/** One MCP request for one account: count it, run its tool on the linked computer, and say what to do if there isn't one. */
import { Deferred, Effect } from "effect";
import { guide } from "../mcp/guide";
import { Dropped, type Account, type CallFailure, type Progress } from "./account";
import catalogue from "./catalogue.json";
import { connecting, mcpEndpoint } from "./mcp";
import { DEFAULT_SERVER, INSTALL, INSTALL_WINDOWS, isTest, type ToolResult } from "./protocol";
import { fault, makeCode, type Asks, type DirectoryApi, type ServerFault, type UsageCalls, type Who } from "./services";
import { newId } from "./signing";
import type { LinkState } from "./store";

/** Calls under way, so a cancel (which comes as its own request) finds its call. */
export type Running = Map<string, Deferred.Deferred<never, Dropped>>;

export interface RelayContext {
  directory: Pick<DirectoryApi, "putCode"> & Asks<UsageCalls>;
  version: string;
  /** The server's public address. */
  origin: string;
  /** Count something without holding up the answer (or failing it). */
  later: (e: Effect.Effect<void, ServerFault>) => Effect.Effect<void>;
  running: Running;
}

const TOOLS = new Set(catalogue.map((t) => t.name));
const say = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

const explain = Effect.fnUntraced(function* (f: CallFailure, account: string, c: RelayContext): Effect.fn.Return<ToolResult, ServerFault> {
  if (f._tag === "Dropped") return say(f.message);
  if (f._tag === "Offline") return say(`The computer with the 404 (${f.computer}) is offline. Turn it on. If it's on, run this on it: 404-agent link`);
  const where = `link ${yield* makeCode(c.directory, account, "agent")}${c.origin === DEFAULT_SERVER ? "" : ` --server ${c.origin}`}`;
  return say(`No computer is linked yet. On the computer the 404 is plugged into, run this (Linux, macOS):\n\n  ${INSTALL} ${where}\n\nOr on Windows, in PowerShell:\n\n  ${INSTALL_WINDOWS} ${where}\n\nIf 404-agent is already installed there: 404-agent ${where}\n\nThe code works once, for 15 minutes. Then try again.`);
});

/** The 404 can be plugged into any computer on the account, and moved. Say so when that's what the agent needs to know. */
function whereabouts(r: ToolResult, on: LinkState, account: Account, who: Who): ToolResult {
  const add = (text: string): ToolResult => ({ ...r, content: [...r.content, { type: "text", text }] });
  if (on.unit.connected) return account.usedOn(who.key.id, on) ? add(`Note: the 404 is now plugged into another computer, ${on.name}. File paths and the undo history are that computer's from here on.`) : r;
  if (!r.isError || account.computer()?.state.unit.connected) return r;
  const away = account.away();
  return add(`No linked computer has the 404 plugged in. Linked: ${account.describe().computers.map((s) => s.name).join(", ")}.${away.length ? ` Offline: ${away.join(", ")}.` : ""} If it's plugged into a computer that isn't linked yet, run 404-agent account code on ${on.name}, then 404-agent link CODE on that one.`);
}

export const serveMcp = Effect.fnUntraced(function* (account: Account, request: Request, who: Who, c: RelayContext): Effect.fn.Return<Response, ServerFault> {
  const body: unknown = request.method === "POST" ? yield* Effect.orElseSucceed(Effect.tryPromise(() => request.clone().json()), () => undefined) : undefined;
  // Request ids repeat between connections, so a cancel only counts with the session id given out below.
  const session = request.headers.get("mcp-session-id"), msg = body as { id?: unknown; method?: string; params?: { requestId?: unknown } } | undefined;
  const slot = (id: unknown) => (session && id !== undefined ? `${who.key.id} ${session} ${JSON.stringify(id)}` : null);
  const cancelled = Effect.fail(new Dropped({ message: "cancelled" }));
  if (msg?.method === "notifications/cancelled") {
    const call = c.running.get(slot(msg.params?.requestId) ?? "");
    if (call) Deferred.doneUnsafe(call, cancelled);
  }
  const app = connecting(body)?.slice(0, 60);
  // A test leaves the key's app alone too, or the next calls of the real app on that key would go under the test's name.
  const counted = !isTest(request);
  if (app) {
    account.wake();
    if (counted) {
      account.setApp(who.key.id, app);
      yield* c.later(c.directory.connected(who.account, app));
    }
  }
  const client = account.app(who.key.id) ?? who.key.name;

  /** Run a tool on the linked computer, until the client says to stop: by hanging up, or with a cancel. */
  const run = (tool: string, args: Record<string, unknown>, signal: AbortSignal, onProgress?: (p: Progress) => void) => Effect.suspend(() => {
    const stop = Deferred.makeUnsafe<never, Dropped>(), key = slot(msg?.id);
    const hungUp = () => { Deferred.doneUnsafe(stop, cancelled); };
    if (signal.aborted) hungUp();
    signal.addEventListener("abort", hungUp, { once: true });
    if (key) c.running.set(key, stop);
    return Effect.raceFirst(account.call(tool, args, onProgress, client), Deferred.await(stop)).pipe(
      Effect.ensuring(Effect.sync(() => {
        signal.removeEventListener("abort", hungUp);
        if (key && c.running.get(key) === stop) c.running.delete(key);
      })),
    );
  });

  const context = yield* Effect.context();
  const endpoint = mcpEndpoint({
    version: c.version,
    guide: (uri) => Effect.sync(() => guide(account.computer()?.state.unit.firmware ?? "unknown", uri) ?? ""),
    run: Effect.runPromiseWith(context),
    call: Effect.fnUntraced(function* (tool, args, o) {
      const t0 = Date.now();
      const on = account.computer()?.state;
      const result = yield* run(tool, args, o.signal, o.onProgress).pipe(
        Effect.map((r) => (on ? whereabouts(r, on, account, who) : r)),
        Effect.catch((f) => explain(f, who.account, c)),
      );
      if (counted) yield* c.later(c.directory.called({ account: who.account, client, tool: TOOLS.has(tool) ? tool : "other", ok: !result.isError, ms: Date.now() - t0 }));
      return result;
    }),
  });
  const response = yield* Effect.tryPromise({ try: () => endpoint(request, body), catch: fault });
  if (msg?.method !== "initialize" || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set("mcp-session-id", newId());
  return new Response(response.body, { status: response.status, headers });
});
