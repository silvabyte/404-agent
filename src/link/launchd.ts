/** The background link on macOS: a launchd agent. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Background } from "./service";

const LABEL = "dev.404agent.link";
const file = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const log = () => join(homedir(), "Library", "Logs", "404-agent.log");
const launchctl = (...args: string[]) => spawnSync("launchctl", args, { encoding: "utf8" });

/** The person's desktop session, or, over SSH with nobody at the screen, their background one. */
const domains = () => ["gui", "user"].map((d) => `${d}/${process.getuid!()}`);
const domain = () => domains().find((d) => launchctl("print", d).status === 0);

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Interactive: macOS slows down background programs, and this one keeps time while a pattern plays. */
export function plist(command: string[], env: Record<string, string>, logFile = log()): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((c) => `    <string>${xml(c)}</string>\n`).join("")}  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>\n`).join("")}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

const unload = () => { for (const d of domains()) launchctl("bootout", `${d}/${LABEL}`); };

function load() {
  const d = domain();
  if (!d) throw new Error("launchd has no session for this user");
  launchctl("enable", `${d}/${LABEL}`);
  // Until the old one has finished what it was doing, launchd refuses the new one. It gets 20 seconds.
  for (const end = Date.now() + 25_000; ; Bun.sleepSync(250)) {
    const r = launchctl("bootstrap", d, file());
    if (r.status === 0) return;
    if (Date.now() > end) throw new Error(`launchctl bootstrap failed: ${(r.stderr ?? "").trim()}`);
  }
}

export const launchd: Background = {
  can: () => !!domain(),
  installed: () => existsSync(file()),
  install(command, env) {
    for (const f of [file(), log()]) mkdirSync(dirname(f), { recursive: true });
    writeFileSync(file(), plist(command, env));
    unload();
    load();
  },
  restart() { unload(); load(); },
  remove() { unload(); rmSync(file(), { force: true }); },
};
