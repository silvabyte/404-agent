/** Keep the link running in the background, from login on: a systemd user service. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SERVICE = "404-agent.service";
const file = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", SERVICE);
const systemctl = (...args: string[]) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

export function canService(): boolean {
  if (process.platform !== "linux") return false;
  const r = systemctl("is-system-running");
  return !r.error && /^(running|degraded|starting|initializing)/.test(r.stdout ?? "");
}

/** systemd splits ExecStart on spaces and expands % and $. */
const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

export function unitFile(command: string[], env: Record<string, string>): string {
  return `[Unit]
Description=404-agent: links your SP-404MKII to your AI
After=network-online.target sound.target

[Service]
ExecStart=${command.map(quote).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}\n`).join("")}Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/** Install or update it, and (re)start it. Throws with systemd's own words if that fails. */
export function startService(command: string[], env: Record<string, string>): void {
  mkdirSync(join(file(), ".."), { recursive: true });
  writeFileSync(file(), unitFile(command, env));
  for (const args of [["daemon-reload"], ["enable", SERVICE], ["restart", SERVICE]]) {
    const r = systemctl(...args);
    if (r.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed: ${(r.stderr ?? "").trim()}`);
  }
}

export function stopService(): boolean {
  if (!existsSync(file())) return false;
  systemctl("disable", "--now", SERVICE);
  rmSync(file(), { force: true });
  systemctl("daemon-reload");
  return true;
}

export const serviceInstalled = () => existsSync(file());
