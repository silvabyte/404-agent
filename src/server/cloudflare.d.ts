/** The few Workers types worker.ts uses. The full package redefines globals that Bun's types own. */
declare module "cloudflare:workers" {
  export interface DurableObjectState {
    id: { toString(): string };
    storage: { sql: { exec(query: string, ...params: unknown[]): { toArray(): unknown[] } }; deleteAll(): Promise<void> };
    acceptWebSocket(ws: CfSocket): void;
    getWebSockets(): CfSocket[];
    setWebSocketAutoResponse(pair: unknown): void;
    waitUntil(p: Promise<unknown>): void;
  }
  export interface CfSocket {
    readyState: number;
    send(text: string): void;
    close(code: number, reason: string): void;
    serializeAttachment(v: unknown): void;
    deserializeAttachment(): unknown;
  }
  export class DurableObject<E = unknown> {
    constructor(ctx: DurableObjectState, env: E);
    protected ctx: DurableObjectState;
    protected env: E;
  }
}
declare const WebSocketPair: new () => { 0: import("cloudflare:workers").CfSocket; 1: import("cloudflare:workers").CfSocket };
declare const WebSocketRequestResponsePair: new (request: string, response: string) => unknown;
