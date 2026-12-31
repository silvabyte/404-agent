import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FirmwareMode } from "./device/safety";
import type { MidiMode } from "./midi/map";

export const HOME = process.env.SP404_AGENT_HOME || join(homedir(), ".404-agent");

export interface Config {
  firmware?: FirmwareMode | "auto";
  port?: string;
  midi?: string;
  midiMode?: MidiMode;
  /** The MCP server this computer links to. Default: https://mcp.404agent.dev */
  server?: string;
  /** Whether sessions are recorded, on this computer. Default: on */
  sessions?: "on" | "off";
}

const file = () => join(HOME, "config.json");

export function loadConfig(): Config {
  try {
    return existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {};
  } catch {
    return {};
  }
}

export function saveConfig(c: Config): void {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(file(), JSON.stringify(c, null, 2) + "\n");
}

export function dir(...parts: string[]): string {
  const d = join(HOME, ...parts);
  mkdirSync(d, { recursive: true });
  return d;
}
