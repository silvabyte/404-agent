/**
 * The MCP endpoint of an account, for both current and older clients (the SDK speaks both). Lists, prompts and the guide
 * are answered here, so an agent can connect before any computer is linked. Tool calls go to the computer.
 */
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import type { Effect } from "effect";
import { GUIDES, REMOTE_INSTRUCTIONS } from "../mcp/guide";
import { FOCUS, promptDescription, PROMPTS, promptText } from "../mcp/prompts";
import type { Progress } from "./account";
import catalogue from "./catalogue.json";
import type { ToolResult } from "./protocol";
import type { ServerFault } from "./services";

export interface McpBackend {
  version: string;
  /** A page of the guide (one of GUIDES), which depends on the 404's firmware. */
  guide: (uri: string) => Effect.Effect<string, ServerFault>;
  /** Run a tool. `signal` says the client gave up on it. */
  call: (tool: string, args: Record<string, unknown>, o: { signal: AbortSignal; onProgress?: (p: Progress) => void }) => Effect.Effect<ToolResult, ServerFault>;
  /** The SDK's handlers are promises. This runs an Effect as one. */
  run: <A, E>(e: Effect.Effect<A, E>) => Promise<A>;
}

/** The app that's connecting, if this message opens a connection (initialize, or server/discover for newer clients). */
export function connecting(body: unknown): string | null {
  const m = body as { method?: string; params?: { clientInfo?: { name?: unknown }; _meta?: Record<string, { name?: unknown } | undefined> } } | null;
  if (m?.method !== "initialize" && m?.method !== "server/discover") return null;
  const name = m.params?.clientInfo?.name ?? m.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name;
  return typeof name === "string" && name ? name : "unknown";
}

/** The tools, prompts and guide of a 404 that's somewhere else. `call` gets there. */
export function relayServer(b: McpBackend): Server {
  const server = new Server(
    { name: "sp404", title: "SP-404MKII live", version: b.version },
    { capabilities: { tools: {}, prompts: {}, resources: {} }, instructions: REMOTE_INSTRUCTIONS },
  );
  server.setRequestHandler("tools/list", () => ({ tools: catalogue as never }));
  server.setRequestHandler("tools/call", async (req, ctx) => {
    const token = ctx.mcpReq._meta?.progressToken;
    const r = await b.run(b.call(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, {
      signal: ctx.mcpReq.signal,
      onProgress: token === undefined ? undefined : (p) => void ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, ...p } }).catch(() => {}),
    }));
    return { ...r };
  });
  server.setRequestHandler("prompts/list", () => ({
    prompts: PROMPTS.map((p) => ({ name: p.name, title: p.title, description: promptDescription(p), arguments: [{ name: "focus", description: FOCUS, required: false }] })),
  }));
  server.setRequestHandler("prompts/get", (req) => {
    const p = PROMPTS.find((x) => x.name === req.params.name);
    if (!p) throw new Error(`no prompt "${req.params.name}"`);
    return { description: promptDescription(p), messages: [{ role: "user" as const, content: { type: "text" as const, text: promptText(p, req.params.arguments?.focus) } }] };
  });
  server.setRequestHandler("resources/list", () => ({ resources: GUIDES }));
  server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
  server.setRequestHandler("resources/read", async (req) => {
    const page = GUIDES.find((g) => g.uri === req.params.uri);
    if (!page) throw new Error(`no resource ${req.params.uri}`);
    return { contents: [{ uri: page.uri, mimeType: page.mimeType, text: await b.run(b.guide(page.uri)) }] };
  });
  return server;
}

export function mcpEndpoint(b: McpBackend) {
  const handler = createMcpHandler(() => relayServer(b));
  return (request: Request, body: unknown) => handler.fetch(request, { parsedBody: body });
}
