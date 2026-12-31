/**
 * The link: dials out to the server and runs the tools agents call, on the 404 plugged into this computer.
 *
 * It opens the 404 when an agent connects, and lets go after half an hour without a call or when another 404-agent command
 * needs it (release.ts), so it can stay running all day.
 */
import { Deferred, Effect, Exit, Fiber, Schedule, type Scope } from "effect";
import type { Problem, WriteRefused } from "../errors";
import type { LiveSession } from "../live/session";
import type { LocalClient } from "../mcp/local";
import { CLOSED, LINK_PROTOCOL, type FromComputer, type ToComputer, type UnitState } from "../server/protocol";
import { sign, type Signer } from "../server/signing";

export interface LinkOptions {
  server: string;
  key: Effect.Effect<Signer | null, Problem | WriteRefused>;
  session: Pick<LiveSession, "firmware" | "playing" | "start" | "close">;
  tools: Pick<LocalClient, "callTool">;
  version: string;
  /** Is a 404 plugged in? */
  plugged: () => boolean;
  log: (m: string) => void;
  idleMs?: number;
  dialMs?: number;
}

/** Why a connection ended. */
type End = "gone" | "replaced" | "dropped";

export class Link {
  private ws: WebSocket | null = null;
  private calls = new Map<string, Fiber.Fiber<void>>();
  private open = false;
  private lastUse = 0;
  private heard = 0;
  private sent = "";

  constructor(private o: LinkOptions) {}

  /** Stay linked until interrupted. Ends with a reason if the server says this computer is no longer on the account. */
  run(): Effect.Effect<string, Problem | WriteRefused> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      yield* Effect.forkScoped(Effect.repeat(this.tick(), Schedule.fixed(5_000)));
      yield* Effect.forkScoped(Effect.repeat(Effect.sync(() => this.ping()), Schedule.fixed(25_000)));
      let wait = 1_000;
      while (true) {
        const t0 = Date.now();
        const end = yield* this.dial().pipe(Effect.ensuring(this.dropCalls()));
        if (end === "gone") return "This computer is no longer on the account. To make a new one: 404-agent link";
        if (end === "replaced") return "404-agent is linked from another window on this computer.";
        wait = Date.now() - t0 > 60_000 ? 1_000 : Math.min(wait * 2, 30_000);
        this.o.log(`not connected to ${this.o.server}, trying again in ${Math.round(wait / 1000)} s`);
        yield* Effect.sleep(wait * (0.75 + Math.random() / 2));
      }
    }));
  }

  private dropCalls() {
    return Effect.suspend(() => {
      this.ws = null;
      return Fiber.interruptAll([...this.calls.values()]);
    });
  }

  private dial(): Effect.Effect<End, Problem | WriteRefused> {
    return Effect.gen({ self: this }, function* () {
      const key = yield* this.o.key;
      if (!key) return "gone";
      const refused = yield* this.refused(key).pipe(Effect.orElseSucceed(() => "dropped" as const));
      if (refused) return refused;
      const url = `${this.o.server}/v1/computer`;
      const authorization = yield* sign(key, "GET", url);
      return yield* Effect.scoped(this.connect(url.replace(/^http/, "ws"), authorization));
    });
  }

  /** WebSocket can't show why it was refused, so ask first. It also tells a removed key from a server that's down. */
  private refused(key: Signer) {
    return Effect.gen({ self: this }, function* () {
      const url = `${this.o.server}/v1/account`;
      const authorization = yield* sign(key, "GET", url);
      const r = yield* Effect.tryPromise((stop) => fetch(url, { headers: { authorization }, signal: AbortSignal.any([stop, AbortSignal.timeout(20_000)]) }));
      if (r.status !== 401) return r.ok ? null : ("dropped" as const);
      const skew = Math.abs(Date.parse(r.headers.get("date") ?? "") - Date.now());
      if (skew <= 200_000) return "gone" as const;
      this.o.log("this computer's clock is wrong. Set it to link.");
      return "dropped" as const;
    });
  }

  /** Hold a connection until it ends. */
  private connect(url: string, authorization: string): Effect.Effect<End, never, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      const opened = Deferred.makeUnsafe<void>(), closed = Deferred.makeUnsafe<End>();
      const ws = yield* Effect.acquireRelease(Effect.sync(() => {
        const ws = new WebSocket(url, { headers: { authorization } } as never);
        ws.onopen = () => {
          Deferred.doneUnsafe(opened, Effect.void);
          this.heard = Date.now();
          this.o.log(`linked to ${this.o.server}`);
          const unit = this.unit();
          this.sent = JSON.stringify(unit);
          this.send({ type: "hello", protocol: LINK_PROTOCOL, version: this.o.version, unit });
        };
        ws.onmessage = (e) => { this.heard = Date.now(); if (e.data !== "pong") this.message(String(e.data)); };
        ws.onclose = (e) => { Deferred.doneUnsafe(closed, Effect.succeed(e.code === CLOSED.revoked ? "gone" : e.code === CLOSED.replaced ? "replaced" : "dropped")); };
        ws.onerror = () => {};
        return ws;
      }), (ws) => Effect.sync(() => ws.close(1000, "bye")));
      this.ws = ws;
      // A server that takes the connection and then says nothing.
      const mute = Deferred.await(opened).pipe(
        Effect.as(false),
        Effect.timeoutOrElse({ duration: this.o.dialMs ?? 20_000, orElse: () => Effect.succeed(true) }),
        Effect.flatMap((silent) => (silent ? Effect.sync((): End => { ws.terminate(); return "dropped"; }) : Effect.never)),
      );
      return yield* Effect.raceFirst(Deferred.await(closed), mute);
    });
  }

  private send(m: FromComputer) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private unit(): UnitState {
    return { connected: this.o.plugged(), firmware: this.o.session.firmware };
  }

  private ping() {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("ping");
  }

  /** Say when the 404 is plugged in or out, and let go of it once nobody has used it for a while. */
  private tick() {
    return Effect.suspend(() => {
      // Two pings unanswered: the network changed under us, or the computer slept. Looked at here, so it's noticed soon after waking up.
      if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.heard > 60_000) this.ws.terminate();
      const unit = this.unit(), now = JSON.stringify(unit);
      if (now !== this.sent && this.ws?.readyState === WebSocket.OPEN) { this.sent = now; this.send({ type: "unit", unit }); }
      return this.open && !this.busy && Date.now() - this.lastUse > (this.o.idleMs ?? 30 * 60_000) ? Effect.asVoid(this.release()) : Effect.void;
    });
  }

  get busy(): boolean { return this.calls.size > 0 || this.o.session.playing; }

  /** Open the 404 if we let go of it. */
  private hold() {
    this.lastUse = Date.now();
    if (this.open) return;
    this.open = true;
    Effect.runFork(this.o.session.start());
  }

  /** Let go of the 404 so another program can use it. False if an agent is in the middle of something. */
  release(): Effect.Effect<boolean> {
    return Effect.suspend(() => {
      if (this.busy) return Effect.succeed(false);
      if (!this.open) return Effect.succeed(true);
      this.open = false;
      return Effect.as(this.o.session.close(), true);
    });
  }

  private message(text: string) {
    let m: ToComputer;
    try { m = JSON.parse(text) as ToComputer; } catch { return; }
    if (m?.type === "wake") this.hold();
    if (m?.type === "cancel") this.calls.get(m.id)?.interruptUnsafe();
    if (m?.type === "call") this.call(m.id, m.name, m.args, m.from);
  }

  private call(id: string, name: string, args: Record<string, unknown>, from?: string) {
    this.send({ type: "ack", id });
    this.hold();
    const run = this.o.tools.callTool(name, args, (_t, p) => this.send({ type: "progress", id, progress: p.progress, total: p.total, message: p.message }), from).pipe(
      Effect.onExit((exit) => Effect.sync(() => { this.lastUse = Date.now(); if (Exit.isSuccess(exit)) this.send({ type: "result", id, result: exit.value as never }); })),
      Effect.catch((e) => Effect.sync(() => this.send({ type: "error", id, message: e.message }))),
      Effect.asVoid,
    );
    const fiber = Effect.runFork(run);
    this.calls.set(id, fiber);
    fiber.addObserver(() => this.calls.delete(id));
  }
}
