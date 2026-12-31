/** Only one program can use the 404 at a time. Commands ask a running link to let go, over a socket in ~/.404-agent. */
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, type Scope } from "effect";
import { attempt, type Problem, type WriteRefused } from "../errors";

type Answer = "ok" | "busy";

const isPipe = (path: string) => path.startsWith("\\\\.\\pipe\\");

/** Where the link of this ~/.404-agent listens. Windows has named pipes for this, and macOS takes no path over 103 bytes. */
export function linkSocket(home: string, platform: string = process.platform): string {
  const path = join(home, "link.sock"), id = () => new Bun.CryptoHasher("sha256").update(resolve(home).toLowerCase()).digest("hex").slice(0, 16);
  if (platform === "win32") return `\\\\.\\pipe\\404-agent-${id()}`;
  if (platform !== "darwin") return path;
  const fits = (p: string) => Buffer.byteLength(p) <= 103;
  return [path, join(tmpdir(), `404-${id()}.sock`)].find(fits) ?? `/tmp/404-${id()}.sock`; // the temporary folder can be a long one too
}

/** Answer such requests for as long as the scope lasts. */
export const listen = (path: string, release: Effect.Effect<boolean>): Effect.Effect<void, Problem | WriteRefused, Scope.Scope> => Effect.asVoid(Effect.acquireRelease(
  attempt(() => {
    if (!isPipe(path)) rmSync(path, { force: true });
    return Bun.listen({
      unix: path,
      socket: { data: async (s) => { s.write((await Effect.runPromise(release)) ? "ok" : "busy"); s.end(); } },
    });
  }),
  (server) => Effect.sync(() => { server.stop(true); if (!isPipe(path)) rmSync(path, { force: true }); }),
));

/** "none" when no link is running. */
export const askRelease = (path: string, timeoutMs = 5000): Effect.Effect<Answer | "none"> => Effect.suspend(() => {
  if (!isPipe(path) && !existsSync(path)) return Effect.succeed("none" as const);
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
