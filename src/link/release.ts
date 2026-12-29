/** Only one program can use the 404 at a time. Commands ask a running link to let go, over a socket in ~/.404-agent. */
import { existsSync, rmSync } from "node:fs";

type Answer = "ok" | "busy";

export function listen(path: string, release: () => Promise<boolean>): { stop: () => void } {
  rmSync(path, { force: true });
  const server = Bun.listen({
    unix: path,
    socket: { data: async (s) => { s.write((await release()) ? "ok" : "busy"); s.end(); } },
  });
  return { stop: () => { server.stop(true); rmSync(path, { force: true }); } };
}

/** "none" when no link is running. */
export async function askRelease(path: string, timeoutMs = 5000): Promise<Answer | "none"> {
  if (!existsSync(path)) return "none";
  return new Promise((resolve) => {
    let got = "";
    const timer = setTimeout(() => resolve("busy"), timeoutMs);
    const done = (a: Answer | "none") => { clearTimeout(timer); resolve(a); };
    Bun.connect({
      unix: path,
      socket: {
        open: (s) => { s.write("release"); },
        data: (_s, d) => { got += d.toString(); },
        close: () => done(got === "ok" ? "ok" : got ? "busy" : "none"),
        connectError: () => done("none"),
      },
    }).catch(() => done("none"));
  });
}
