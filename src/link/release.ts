/** Only one program can use the 404 at a time. Commands ask a running link to let go, over a socket in ~/.404-agent. */
import { existsSync, rmSync } from "node:fs";
import { Effect, type Scope } from "effect";
import { attempt, type Problem, type WriteRefused } from "../errors";

type Answer = "ok" | "busy";

/** Answer such requests for as long as the scope lasts. */
export const listen = (path: string, release: Effect.Effect<boolean>): Effect.Effect<void, Problem | WriteRefused, Scope.Scope> => Effect.asVoid(Effect.acquireRelease(
  attempt(() => {
    rmSync(path, { force: true });
    return Bun.listen({
      unix: path,
      socket: { data: async (s) => { s.write((await Effect.runPromise(release)) ? "ok" : "busy"); s.end(); } },
    });
  }),
  (server) => Effect.sync(() => { server.stop(true); rmSync(path, { force: true }); }),
));

/** "none" when no link is running. */
export const askRelease = (path: string, timeoutMs = 5000): Effect.Effect<Answer | "none"> => Effect.suspend(() => {
  if (!existsSync(path)) return Effect.succeed("none" as const);
  return Effect.callback<Answer | "none">((resume) => {
    let got = "";
    const done = (a: Answer | "none") => resume(Effect.succeed(a));
    Bun.connect({
      unix: path,
      socket: {
        open: (s) => { s.write("release"); },
        data: (_s, d) => { got += d.toString(); },
        close: () => done(got === "ok" ? "ok" : got ? "busy" : "none"),
        connectError: () => done("none"),
      },
    }).catch(() => done("none"));
  }).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.succeed("busy" as const) }));
});
