/** How 404-agent is run here: from its source with Bun, or as a program of its own (scripts/build.ts). */
import { dirname, join, resolve } from "node:path";

/** Bun keeps the source of a built program under a made-up root. */
export const built = /^(\/\$bunfs\b|[A-Z]:[\\/]~BUN\b)/i.test(import.meta.dir);

/** What to run to start 404-agent again. */
export const SELF: string[] = built ? [process.execPath] : [process.execPath, join(import.meta.dir, "cli.ts")];

/** Where the programs that come with it are (native/). */
export const beside = (name: string) => join(built ? dirname(process.execPath) : resolve(import.meta.dir, "../native/build"), process.platform === "win32" ? `${name}.exe` : name);
