/**
 * Call the MCP tools in-process, without an AI client: powers `404-agent call`, `404-agent tools` and the link,
 * so scripts, cron jobs and tests can use exactly what a connected agent uses.
 */
import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type McpServer } from "@modelcontextprotocol/server";
import { Effect, type Scope } from "effect";
import { messageOf, Problem } from "../errors";
import { FROM } from "../sessions/mcp";

export interface ToolInfo { name: string; title?: string; description?: string; inputSchema: Record<string, unknown> }
export interface ToolResult { content: Array<{ type: string; text?: string }>; isError?: boolean }

export interface Progress { progress: number; total?: number; message?: string }

export interface LocalClient {
  listTools: Effect.Effect<ToolInfo[], Problem>;
  /** `onProgress` hears progress messages during long calls (e.g. listenSeconds). `from` is the agent it's for. Interrupting it cancels the call. */
  callTool(name: string, args: Record<string, unknown>, onProgress?: (message: string, p: Progress) => void, from?: string): Effect.Effect<ToolResult, Problem>;
}

interface Pending { answer: (r: Effect.Effect<any, Problem>) => void; onProgress?: (message: string, p: Progress) => void }

/** A client connected to `server` for as long as the scope lasts. */
export const localClient = Effect.fnUntraced(function* (server: McpServer, version: string): Effect.fn.Return<LocalClient, never, Scope.Scope> {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, Pending>();
  let nextId = 0;
  mine.onmessage = (m: any) => {
    if (m.method === "notifications/progress") {
      if (typeof m.params?.message === "string") pending.get(m.params.progressToken)?.onProgress?.(m.params.message, m.params);
      return;
    }
    if (!("result" in m || "error" in m)) return;
    const p = pending.get(m.id);
    pending.delete(m.id);
    p?.answer(m.error ? Effect.fail(new Problem({ message: m.error.message ?? "MCP error" })) : Effect.succeed(m.result));
  };
  const send = (m: Record<string, unknown>) => Effect.tryPromise({ try: () => mine.send({ jsonrpc: "2.0", ...m } as never), catch: (e) => new Problem({ message: messageOf(e) }) });
  const request = <A>(method: string, params: Record<string, unknown>, onProgress?: Pending["onProgress"]) => Effect.callback<A, Problem>((answer) => {
    const id = ++nextId;
    pending.set(id, { answer, onProgress });
    Effect.runFork(Effect.catch(send({ id, method, params: { ...params, _meta: { ...(params._meta as object), ...(onProgress ? { progressToken: id } : {}) } } }), (e) => Effect.sync(() => {
      pending.delete(id);
      answer(Effect.fail(e));
    })));
    return Effect.suspend(() => pending.delete(id) ? Effect.ignore(send({ method: "notifications/cancelled", params: { requestId: id } })) : Effect.void);
  });
  yield* Effect.acquireRelease(Effect.promise(() => server.connect(theirs)), () => Effect.promise(() => mine.close().catch(() => {})));
  // The two ends are in the same process: this can't fail unless the server is broken.
  yield* Effect.orDie(Effect.gen(function* () {
    yield* Effect.promise(() => mine.start());
    yield* request("initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "404-agent-cli", version } });
    yield* send({ method: "notifications/initialized" });
  }));
  return {
    listTools: Effect.map(request<{ tools: ToolInfo[] }>("tools/list", {}), (r) => r.tools),
    callTool: (name, args, onProgress, from) => request("tools/call", { name, arguments: args, _meta: { [FROM]: from ?? "" } }, onProgress),
  };
});
