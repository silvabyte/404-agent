// Write src/server/catalogue.json: the tool list the server hands to agents. The tools run on the linked computer, so
// the server only needs their names, descriptions and inputs. A test fails if this is out of date.
//   bun scripts/catalogue.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Layer } from "effect";
import { Session } from "../src/live/session";
import { localClient } from "../src/mcp/local";
import { computerLayer, createServer } from "../src/mcp/server";

export const CATALOGUE = resolve(import.meta.dir, "../src/server/catalogue.json");

export const catalogue: Effect.Effect<string> = Effect.scoped(Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "404-agent-catalogue-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
  const session = Session.layer({ fake: true, firmware: "stock", midiMap: { mode: "A" }, patternsDir: () => home, historyDir: () => join(home, "history") });
  const server = yield* createServer("0").pipe(Effect.provide(Layer.mergeAll(session, computerLayer({ storeDir: () => home }))));
  const client = yield* localClient(server, "0");
  return JSON.stringify(yield* Effect.orDie(client.listTools), null, 1) + "\n";
}));

if (import.meta.main) writeFileSync(CATALOGUE, await Effect.runPromise(catalogue));
