/** The little bit of platform each side provides: Durable Objects on Cloudflare (worker.ts), bun:sqlite elsewhere (host.ts). */
import type { UnitState } from "./protocol";

export type SqlValue = string | number | null;
export interface Sql { all<T>(query: string, ...params: SqlValue[]): T[] }

export interface LinkState {
  keyId: string; name: string; version: string; unit: UnitState; since: number;
  /** When this computer said a 404 was plugged in. Not there while none is. */
  pluggedAt?: number;
}

/** One linked computer's open socket. `state` survives the server going to sleep. */
export interface LinkSocket {
  state: LinkState;
  send(text: string): void;
  close(code: number, reason: string): void;
}

export const today = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
