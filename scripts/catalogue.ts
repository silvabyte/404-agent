// Write src/server/catalogue.json: the tool list the server hands to agents. The tools run on the linked computer, so
// the server only needs their names, descriptions and inputs. A test fails if this is out of date.
//   bun scripts/catalogue.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LiveSession } from "../src/live/session";
import { localClient } from "../src/mcp/local";
import { createServer } from "../src/mcp/server";

export const CATALOGUE = resolve(import.meta.dir, "../src/server/catalogue.json");

export async function catalogue(): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "404-agent-catalogue-"));
  const session = new LiveSession({ fake: true, firmware: "stock", midiMap: { mode: "A" }, patternsDir: () => home, historyDir: () => join(home, "history") });
  const client = await localClient(createServer(session, { version: "0", storeDir: () => home }), "0");
  try {
    return JSON.stringify(await client.listTools(), null, 1) + "\n";
  } finally {
    await client.close();
    await session.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) writeFileSync(CATALOGUE, await catalogue());
