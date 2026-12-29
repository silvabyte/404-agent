/**
 * Call the MCP tools in-process, without an AI client: powers `404-agent call` and `404-agent tools`,
 * so scripts, cron jobs and tests can use exactly what a connected agent uses.
 */
import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type McpServer } from "@modelcontextprotocol/server";

export interface ToolInfo { name: string; title?: string; description?: string; inputSchema: Record<string, unknown> }
export interface ToolResult { content: Array<{ type: string; text?: string }>; isError?: boolean }

export interface Progress { progress: number; total?: number; message?: string }

export interface LocalClient {
  listTools(): Promise<ToolInfo[]>;
  /** `onProgress` hears progress messages during long calls (e.g. listenSeconds). */
  callTool(name: string, args: Record<string, unknown>, onProgress?: (message: string, p: Progress) => void, signal?: AbortSignal): Promise<ToolResult>;
  close(): Promise<void>;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export async function localClient(server: McpServer, version: string): Promise<LocalClient> {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, Pending>();
  const progress = new Map<number, (message: string, p: Progress) => void>();
  let nextId = 0;
  mine.onmessage = (m: any) => {
    if (m.method === "notifications/progress") {
      const on = progress.get(m.params?.progressToken);
      if (on && typeof m.params?.message === "string") on(m.params.message, m.params);
      return;
    }
    const p = typeof m.id === "number" ? pending.get(m.id) : undefined;
    if (!p || !("result" in m || "error" in m)) return;
    pending.delete(m.id);
    progress.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message ?? "MCP error"));
    else p.resolve(m.result);
  };
  await server.connect(theirs);
  await mine.start();
  const request = (method: string, params: Record<string, unknown>, onProgress?: (message: string, p: Progress) => void, signal?: AbortSignal) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      signal?.addEventListener("abort", () => {
        if (!pending.delete(id)) return;
        progress.delete(id);
        void mine.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }).catch(() => {});
        reject(new Error("cancelled"));
      }, { once: true });
      pending.set(id, { resolve, reject });
      if (onProgress) progress.set(id, onProgress);
      mine.send({ jsonrpc: "2.0", id, method, params: onProgress ? { ...params, _meta: { progressToken: id } } : params }).catch(reject);
    });
  await request("initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "404-agent-cli", version } });
  await mine.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    listTools: async () => (await request("tools/list", {})).tools,
    callTool: (name, args, onProgress, signal) => request("tools/call", { name, arguments: args }, onProgress, signal),
    close: () => mine.close(),
  };
}
