/** Records an MCP server's tool calls as they come in and go out, so also the ones that no tool gets to see. */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { Recorder } from "./recorder";

/** Who a call is from, when it was passed on (link.ts). Goes in its _meta. */
export const FROM = "404-agent/from";
const CLIENT = "io.modelcontextprotocol/clientInfo";

interface Request { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown>; requestId?: unknown; clientInfo?: { name?: string }; _meta?: Record<string, unknown> } }
interface Response { id?: unknown; result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } }

export interface Calls {
  /** The recorded call behind a tool's request, and what the agent put in it. */
  of(ctx: ServerContext): { id: string; args: Record<string, unknown> } | undefined;
}

export function recordCalls(server: McpServer, recorder: Recorder): Calls {
  const calls = new Map<string, { id: string; args: Record<string, unknown> }>();
  const key = (id: unknown) => JSON.stringify(id);
  let client: string | undefined;

  const came = (m: Request) => {
    if (m.method === "initialize") client = m.params?.clientInfo?.name;
    if (m.method === "tools/call") {
      const meta = m.params?._meta, args = m.params?.arguments ?? {};
      const from = meta?.[FROM] ?? (meta?.[CLIENT] as { name?: string } | undefined)?.name ?? client;
      const id = recorder.begin(typeof from === "string" ? from : undefined, m.params?.name ?? "", args);
      if (id) calls.set(key(m.id), { id, args });
    }
    if (m.method === "notifications/cancelled") done(m.params?.requestId, { text: [], cancelled: true });
  };
  const went = (m: Response) => {
    if (m.error) done(m.id, { text: [m.error.message ?? "error"], isError: true });
    else if (m.result) done(m.id, { text: (m.result.content ?? []).map((c) => c.text ?? ""), isError: m.result.isError });
  };
  const done = (request: unknown, answer: Parameters<Recorder["end"]>[1]) => {
    const c = calls.get(key(request));
    if (!c) return;
    calls.delete(key(request));
    recorder.end(c.id, answer);
  };

  const connect = server.connect.bind(server);
  server.connect = (transport) => {
    const send = transport.send.bind(transport), before = transport.onmessage;
    // The server calls the handler that was there before its own.
    transport.onmessage = (m, extra) => { before?.(m, extra); came(m as Request); };
    transport.send = (m, o) => { went(m as Response); return send(m, o); };
    return connect(transport);
  };
  return { of: (ctx) => calls.get(key(ctx.mcpReq.id)) };
}

/** What's in `asked` that a tool's schema dropped, as paths like settings.volume. */
export function dropped(asked: unknown, understood: unknown, at = ""): string[] {
  if (Array.isArray(asked) && Array.isArray(understood)) return asked.flatMap((a, i) => dropped(a, understood[i], `${at}[${i}]`));
  if (typeof asked !== "object" || asked === null || typeof understood !== "object" || understood === null) return [];
  return Object.entries(asked).flatMap(([k, v]) => {
    const path = at ? `${at}.${k}` : k;
    return k in understood ? dropped(v, (understood as Record<string, unknown>)[k], path) : [path];
  });
}
