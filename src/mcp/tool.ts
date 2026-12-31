/** What every tool is built from: its inputs as a zod schema (what agents see), and its work as an Effect. */
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { Cause, Context, Effect } from "effect";
import { z } from "zod";
import { messageOf, type UnitError } from "../errors";
import { clip, MOST } from "./brief";
import type { LiveSession } from "../live/session";
import type { LocalFiles } from "./files";
import type { PadAudio } from "./audio";
import { dropped, type Calls } from "../sessions/mcp";
import { CurrentCall } from "../sessions/recorder";

/** The computer the tools run on: where things are kept, and which files the agent may use. */
export class Computer extends Context.Service<Computer, {
  /** Local git store for snapshots. */
  storeDir: () => string;
  /** Where sounds made or exported on the host go. */
  soundsDir: () => string;
  files: LocalFiles;
}>()("404-agent/mcp/Computer") {}

export type Content = { type: "text"; text: string };
export type Result = { content: Content[]; isError?: boolean };

export const json = (v: unknown) => JSON.stringify(v);
export const ok = (data: unknown, ...extra: string[]): Result => ({ content: [{ type: "text", text: typeof data === "string" ? data : json(data) }, ...extra.map((text) => ({ type: "text" as const, text }))] });
export const fail = (msg: string): Result => ({ content: [{ type: "text", text: msg }], isError: true });

/** The last line of defence, for a unit that's fuller than anyone thought. Tools keep their own answers shorter than this. */
const bounded = (r: Result): Result => {
  let room = MOST;
  return {
    ...r,
    content: r.content.flatMap((c) => {
      if (room <= 0) return [];
      const text = clip(c.text, room, "Ask for less at a time: a smaller limit, or one bank, pad or folder");
      room -= c.text.length;
      return [{ ...c, text }];
    }),
  };
};

/** What the tool groups in tools/ get. */
export interface Kit {
  session: LiveSession;
  computer: Computer["Service"];
  audio: PadAudio;
  /** The project given, or the one the unit is in. */
  project(given?: number): Effect.Effect<number, UnitError>;
  tool: Register;
}

interface ToolInfo<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
}
export type Register = <S extends z.ZodObject>(name: string, info: ToolInfo<S>, run: (args: z.output<S>, ctx: ServerContext) => Effect.fn.Return<Result, UnitError>) => void;

/**
 * Register tools on `server`. Expected failures (no unit, refused write, bad input) become tool errors the agent can
 * read and act on. Calls wait for the session's first connection attempt, which may still be running when the client
 * connects. A client that cancels interrupts the tool; changes to the unit finish anyway (history.ts).
 */
export const registrar = (server: McpServer, session: LiveSession, calls?: Calls): Register => (name, info, run) => {
  const work = Effect.fnUntraced(run);
  const answer = (args: any, ctx: ServerContext) => Effect.suspend(() => session.ready).pipe(
    Effect.andThen(Effect.suspend(() => work(args, ctx))),
    Effect.map(bounded),
    Effect.catchTag("WriteRefused", (e) => Effect.succeed(fail(`Refused: ${e.message}`))),
    Effect.catchTag("DeviceUnavailable", (e) => Effect.succeed(fail(`Unit unavailable: ${e.message}`))),
    Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(fail(messageOf(Cause.squash(cause)))))),
  );
  const recorded = (args: unknown, ctx: ServerContext) => {
    const call = calls?.of(ctx);
    if (!call) return answer(args, ctx);
    const inputs = dropped(call.args, args);
    if (inputs.length) session.opts.recorder?.add({ type: "ignored", call: call.id, inputs });
    return Effect.provideService(answer(args, ctx), CurrentCall, call.id);
  };
  server.registerTool(name, info, ((args: unknown, ctx: ServerContext) => Effect.runPromise(recorded(args, ctx), { signal: ctx.mcpReq.signal })) as never);
};

/** Tell the client how far a long job is, if it asked (a progressToken). That also keeps clients from giving up on it. */
export const report = (ctx: ServerContext, progress: number, total: number, message: string) => {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  return progressToken === undefined ? Effect.void : Effect.ignore(Effect.tryPromise(() => ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress, total, message } })));
};

/** Wait `ms`, sending progress each second if the client asked for it (a progressToken). */
export const waitAWhile = Effect.fnUntraced(function* (ms: number, ctx: ServerContext, message = "listening") {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  const end = Date.now() + ms;
  for (let progress = 0; ; ) {
    const left = end - Date.now();
    if (left <= 0) return;
    yield* Effect.sleep(Math.min(left, 1000));
    // Timers can fire a hair early. The last sliver isn't worth another message.
    if (progressToken === undefined || end - Date.now() <= 50) continue;
    yield* report(ctx, ++progress, Math.ceil(ms / 1000), `${message}: ${Math.ceil((end - Date.now()) / 1000)} s left`);
  }
});
