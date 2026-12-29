/**
 * The link: dials out to the server and runs the tools agents call, on the 404 plugged into this computer.
 *
 * It opens the 404 when an agent connects, and lets go after half an hour without a call or when another 404-agent command
 * needs it (release.ts), so it can stay running all day.
 */
import type { LiveSession } from "../live/session";
import type { LocalClient } from "../mcp/local";
import { CLOSED, LINK_PROTOCOL, type FromComputer, type ToComputer, type UnitState } from "../server/protocol";
import { sign, type Signer } from "../server/signing";

export interface LinkOptions {
  server: string;
  key: () => Signer | null;
  session: LiveSession;
  tools: LocalClient;
  version: string;
  /** Is a 404 plugged in? */
  plugged: () => boolean;
  log: (m: string) => void;
  idleMs?: number;
  dialMs?: number;
}

export class Link {
  private ws: WebSocket | null = null;
  private calls = new Map<string, AbortController>();
  private open = false;
  private lastUse = 0;
  private stopped = false;
  private heard = 0;
  private sent = "";
  private timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(private o: LinkOptions) {}

  /** Stay linked until stop(). Resolves with a reason if the server says this computer is no longer on the account. */
  async run(): Promise<string | null> {
    this.timers = [setInterval(() => this.tick(), 5_000), setInterval(() => this.ping(), 25_000)];
    let wait = 1_000;
    try {
      while (!this.stopped) {
        const t0 = Date.now();
        const end = await this.dial();
        this.ws = null;
        for (const c of this.calls.values()) c.abort();
        if (this.stopped) break;
        if (end === "gone") return "This computer is no longer on the account. To make a new one: 404-agent link";
        if (end === "replaced") return "404-agent is linked from another window on this computer.";
        wait = Date.now() - t0 > 60_000 ? 1_000 : Math.min(wait * 2, 30_000);
        this.o.log(`not connected to ${this.o.server}, trying again in ${Math.round(wait / 1000)} s`);
        await Bun.sleep(wait * (0.75 + Math.random() / 2));
      }
      return null;
    } finally {
      this.timers.forEach(clearInterval);
    }
  }

  private async dial(): Promise<"gone" | "replaced" | "dropped"> {
    const key = this.o.key();
    if (!key) return "gone";
    const url = `${this.o.server}/v1/computer`;
    // WebSocket can't show why it was refused, so ask first. It also tells a removed key from a server that's down.
    try {
      const r = await fetch(`${this.o.server}/v1/account`, { headers: { authorization: await sign(key, "GET", `${this.o.server}/v1/account`) }, signal: AbortSignal.timeout(20_000) });
      if (r.status === 401) {
        const skew = Math.abs(Date.parse(r.headers.get("date") ?? "") - Date.now());
        if (skew > 200_000) { this.o.log("this computer's clock is wrong. Set it to link."); return "dropped"; }
        return "gone";
      }
      if (!r.ok) return "dropped";
    } catch { return "dropped"; }
    const authorization = await sign(key, "GET", url);
    return new Promise((resolve) => {
      const ws = new WebSocket(url.replace(/^http/, "ws"), { headers: { authorization } } as never);
      this.ws = ws;
      // A server that takes the connection and then says nothing.
      const timer = setTimeout(() => { ws.terminate(); resolve("dropped"); }, this.o.dialMs ?? 20_000);
      ws.onopen = () => {
        clearTimeout(timer);
        this.heard = Date.now();
        this.o.log(`linked to ${this.o.server}`);
        const unit = this.unit();
        this.sent = JSON.stringify(unit);
        this.send({ type: "hello", protocol: LINK_PROTOCOL, version: this.o.version, unit });
      };
      ws.onmessage = (e) => { this.heard = Date.now(); if (e.data !== "pong") void this.message(String(e.data)); };
      ws.onclose = (e) => { clearTimeout(timer); resolve(e.code === CLOSED.revoked ? "gone" : e.code === CLOSED.replaced ? "replaced" : "dropped"); };
      ws.onerror = () => {};
    });
  }

  private send(m: FromComputer) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private unit(): UnitState {
    return { connected: this.o.plugged(), firmware: this.o.session.firmware };
  }

  private ping() {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    // Two pings unanswered: the network changed under us.
    if (Date.now() - this.heard > 60_000) return void ws.terminate();
    ws.send("ping");
  }

  private tick() {
    const unit = this.unit(), now = JSON.stringify(unit);
    if (now !== this.sent && this.ws?.readyState === WebSocket.OPEN) { this.sent = now; this.send({ type: "unit", unit }); }
    if (this.open && !this.busy && Date.now() - this.lastUse > (this.o.idleMs ?? 30 * 60_000)) void this.release();
  }

  get busy(): boolean { return this.calls.size > 0 || !!this.o.session.playing; }

  /** Open the 404 if we let go of it. */
  private hold() {
    this.lastUse = Date.now();
    if (this.open) return;
    this.open = true;
    void this.o.session.start().catch((e) => this.o.log((e as Error).message));
  }

  /** Let go of the 404 so another program can use it. False if an agent is in the middle of something. */
  async release(): Promise<boolean> {
    if (this.busy) return false;
    if (this.open) {
      this.open = false;
      await this.o.session.close();
    }
    return true;
  }

  private async message(text: string) {
    let m: ToComputer;
    try { m = JSON.parse(text) as ToComputer; } catch { return; }
    if (m.type === "wake") return this.hold();
    if (m.type === "cancel") return this.calls.get(m.id)?.abort();
    if (m.type !== "call") return;
    const { id, name, args } = m, stop = new AbortController();
    this.send({ type: "ack", id });
    this.calls.set(id, stop);
    this.hold();
    try {
      const r = await this.o.tools.callTool(name, args, (_t, p) => this.send({ type: "progress", id, progress: p.progress, total: p.total, message: p.message }), stop.signal);
      this.send({ type: "result", id, result: r as never });
    } catch (e) {
      this.send({ type: "error", id, message: (e as Error).message });
    } finally {
      this.calls.delete(id);
      this.lastUse = Date.now();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ws?.close(1000, "bye");
    await this.o.session.close();
  }
}
