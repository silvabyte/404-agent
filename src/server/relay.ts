/** One MCP request for one account: count it, run its tool on the linked computer, and say what to do if there isn't one. */
import type { Account, CallFailure } from "./account";
import type { Call } from "./directory";
import { makeCode, type DirectoryApi, type Who } from "./http";
import { connecting, mcpEndpoint } from "./mcp";
import { newId } from "./signing";
import { DEFAULT_SERVER, INSTALL, type ToolResult } from "./protocol";
import catalogue from "./catalogue.json";

export interface RelayDirectory extends DirectoryApi {
  connected(account: string, client: string): void | Promise<void>;
  called(c: Call): void | Promise<void>;
}

export interface RelayContext {
  directory: RelayDirectory;
  version: string;
  /** The server's public address. */
  origin: string;
  /** Let this finish after the response is sent. */
  later: (p: Promise<unknown>) => void;
  /** Calls under way, so a cancel (which comes as its own request) finds its call. */
  running: Map<string, AbortController>;
}

const TOOLS = new Set(catalogue.map((t) => t.name));
const say = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

async function explain(f: CallFailure, account: string, c: RelayContext): Promise<ToolResult> {
  if (f.failed === "dropped") return say(f.message);
  if (f.failed === "offline") return say(`The computer with the 404 (${f.computer}) is offline. Turn it on. If it's on, run this on it: 404-agent link`);
  const where = `link ${await makeCode(c, account)}${c.origin === DEFAULT_SERVER ? "" : ` --server ${c.origin}`}`;
  return say(`No computer is linked yet. On the computer the 404 is plugged into (Linux), run:\n\n  ${INSTALL} ${where}\n\nIf 404-agent is already installed there: 404-agent ${where}\n\nThe code works once, for 15 minutes. Then try again.`);
}

export async function serveMcp(account: Account, request: Request, who: Who, c: RelayContext): Promise<Response> {
  let body: unknown;
  if (request.method === "POST") try { body = await request.clone().json(); } catch {}
  // Request ids repeat between connections, so a cancel only counts with the session id given out below.
  const session = request.headers.get("mcp-session-id"), msg = body as { id?: unknown; method?: string; params?: { requestId?: unknown } } | undefined;
  const slot = (id: unknown) => (session && id !== undefined ? `${who.key.id} ${session} ${JSON.stringify(id)}` : null);
  if (msg?.method === "notifications/cancelled") c.running.get(slot(msg.params?.requestId) ?? "")?.abort();
  const app = connecting(body);
  if (app) {
    account.wake();
    c.later(Promise.resolve(c.directory.connected(who.account, app.slice(0, 60))));
  }
  const endpoint = mcpEndpoint({
    version: c.version,
    firmware: () => account.computer()?.state.unit.firmware ?? "unknown",
    call: async (tool, args, o) => {
      const t0 = Date.now(), stop = new AbortController(), key = slot(msg?.id);
      if (o.signal?.aborted) stop.abort();
      o.signal?.addEventListener("abort", () => stop.abort(), { once: true });
      if (key) c.running.set(key, stop);
      const r = await account.call(tool, args, { ...o, signal: stop.signal }).finally(() => { if (key) c.running.delete(key); });
      const result = "failed" in r ? await explain(r, who.account, c) : r;
      // Counted by the agent's key name, so "Claude Code" reads the same however it connected.
      c.later(Promise.resolve(c.directory.called({ account: who.account, client: who.key.name, tool: TOOLS.has(tool) ? tool : "other", ok: !result.isError, ms: Date.now() - t0 })));
      return result;
    },
  });
  const response = await endpoint(request, body);
  if (msg?.method !== "initialize" || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set("mcp-session-id", newId());
  return new Response(response.body, { status: response.status, headers });
}
