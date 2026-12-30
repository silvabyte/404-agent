/**
 * The background link on Windows. A service or a scheduled task at login takes an administrator, so it's one of the
 * person's startup apps (Settings > Apps > Startup shows it, and can turn it off). The USB helper runs it without a window,
 * and starts it again if it fails: `keep` in native/windows.c.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "../config";
import { beside } from "../self";
import type { Background } from "./service";

const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", NAME = "404-agent";
/** Windows cuts off a startup command after 260 characters, so what to run is in a file. */
const file = () => join(HOME, "link.txt");
const helper = () => beside("404-agent-usb");

function reg(...args: string[]) {
  const r = spawnSync("reg", args, { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`reg ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim()}`);
}

/** What `keep` reads. */
export const keepFile = (log: string, command: string[], env: Record<string, string>): string =>
  [log, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "", ...command, ""].join("\r\n");

const start = () => { Bun.spawn([helper(), "keep", file()], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).unref(); };
/** Waits until the link has finished what it's doing. */
const stop = () => { spawnSync(helper(), ["stop", file()], { windowsHide: true }); };

export const startup: Background = {
  can: () => existsSync(helper()),
  installed: () => existsSync(file()),
  install(command, env) {
    mkdirSync(dirname(file()), { recursive: true });
    stop();
    writeFileSync(file(), keepFile(join(HOME, "link.log"), command, env));
    reg("add", RUN, "/v", NAME, "/t", "REG_SZ", "/d", `"${helper()}" keep "${file()}"`, "/f");
    start();
  },
  restart() { stop(); start(); },
  remove() {
    stop();
    try { reg("delete", RUN, "/v", NAME, "/f"); } catch {} // turned off or taken out by hand
    rmSync(file(), { force: true });
  },
};
