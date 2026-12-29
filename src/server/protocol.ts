/**
 * What the server and a linked computer say to each other over the computer's WebSocket
 * (GET /v1/computer, signed). The computer dials out, so nothing on it needs an open port.
 * Additive only: older computers stay linked to a newer server.
 */
export const LINK_PROTOCOL = 1;

export interface UnitState { connected: boolean; firmware: "stock" | "doomos" | "unknown" }

export type FromComputer =
  | { type: "hello"; protocol: number; version: string; unit: UnitState }
  | { type: "unit"; unit: UnitState }
  /** Sent the moment a call arrives, so a computer that went to sleep is noticed in seconds. */
  | { type: "ack"; id: string }
  | { type: "progress"; id: string; progress: number; total?: number; message?: string }
  | { type: "result"; id: string; result: ToolResult }
  | { type: "error"; id: string; message: string };

export type ToComputer =
  | { type: "call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "cancel"; id: string }
  /** An agent just connected: start listening to the unit, so it can say what happened from here on. */
  | { type: "wake" };

export interface ToolResult { content: Array<{ type: "text"; text: string }>; isError?: boolean }

/** WebSocket close codes the computer acts on. */
export const CLOSED = { revoked: 4001, replaced: 4002, silent: 4003 } as const;

export const DEFAULT_SERVER = "https://mcp.404agent.dev";
export const INSTALL = "curl -fsSL https://404agent.dev/install.sh | sh -s --";
