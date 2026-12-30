/**
 * Keep the link running in the background, from login on, with what the system has for it: a systemd user service, a
 * launchd agent (launchd.ts) or a Windows startup app (startup.ts). Each starts the link again if it fails, and lets it
 * finish a change to the unit when it's stopped.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Effect } from "effect";
import { attempt, type Problem, type WriteRefused } from "../errors";
import { launchd } from "./launchd";
import { startup } from "./startup";

/** These throw with the system's own words when something fails. */
export interface Background {
  /** Can this user have one here? */
  can(): boolean;
  installed(): boolean;
  /** Install or update it, and (re)start it. */
  install(command: string[], env: Record<string, string>): void;
  restart(): void;
  /** Stop it and take it out. */
  remove(): void;
}

export const SERVICE = "404-agent.service";
const file = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", SERVICE);
const systemctl = (...args: string[]) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

/** systemd splits ExecStart on spaces and expands % and $. */
const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

/** It can start before the network is there: user services can't wait for that, so the link does (cli.ts, link.ts). */
export function unitFile(command: string[], env: Record<string, string>): string {
  return `[Unit]
Description=404-agent: links your SP-404MKII to your AI
After=sound.target

[Service]
ExecStart=${command.map(quote).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}\n`).join("")}Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function must(...args: string[]) {
  const r = systemctl(...args);
  if (r.status !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed: ${(r.stderr ?? "").trim()}`);
}

const systemd: Background = {
  can() {
    const r = systemctl("is-system-running");
    return !r.error && /^(running|degraded|starting|initializing)/.test(r.stdout ?? "");
  },
  installed: () => existsSync(file()),
  install(command, env) {
    mkdirSync(join(file(), ".."), { recursive: true });
    writeFileSync(file(), unitFile(command, env));
    must("daemon-reload");
    must("enable", SERVICE);
    must("restart", SERVICE);
  },
  restart: () => must("restart", SERVICE),
  remove() {
    systemctl("disable", "--now", SERVICE);
    rmSync(file(), { force: true });
    systemctl("daemon-reload");
  },
};

const here = process.platform === "darwin" ? launchd : process.platform === "win32" ? startup : systemd;

type Done<A> = Effect.Effect<A, Problem | WriteRefused>;

export const canService = () => here.can();
export const serviceInstalled = () => here.installed();
/** Install or update it, and (re)start it. */
export const startService = (command: string[], env: Record<string, string>): Done<void> => attempt(() => here.install(command, env));
/** Stop it and take it out. False if it wasn't there. */
export const stopService: Done<boolean> = attempt(() => here.installed() && (here.remove(), true));
/** Start it again, after an update. False if it isn't there. */
export const restartService: Done<boolean> = attempt(() => here.installed() && (here.restart(), true));
