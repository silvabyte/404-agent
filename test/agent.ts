/** A real MCP client on a simulated 404, the way an agent has it. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import type { FakeSp404 } from "../src/device/fake";
import type { FirmwareMode } from "../src/device/safety";
import { LiveSession, Session } from "../src/live/session";
import { computerLayer, createServer } from "../src/mcp/server";
import type { Recorder } from "../src/sessions/recorder";
import { run } from "./run";

export const tmp = mkdtempSync(join(tmpdir(), "404-agent-mcp-"));
const sessions: LiveSession[] = [];

/** `unit` and `home` carry on from another connection: the same 404, or the same computer. */
export async function connect(o: { firmware?: FirmwareMode | "auto"; fake?: boolean; unit?: FakeSp404; home?: string; recorder?: Recorder } = {}) {
  const home = o.home ?? mkdtempSync(join(tmp, "h-"));
  const session = new LiveSession({
    fake: o.fake ?? true,
    firmware: o.firmware ?? "stock",
    midiMap: { mode: "A" },
    // Never pick up real hardware during tests.
    port: "/nonexistent/sp404-test",
    midi: "/nonexistent/sp404-test-midi",
    log: () => {},
    recorder: o.recorder,
    patternsDir: () => { const d = join(home, "patterns"); mkdirSync(d, { recursive: true }); return d; },
    historyDir: () => join(home, "history"),
  });
  sessions.push(session);
  if (o.unit) (session as unknown as { fakeUnit: FakeSp404 }).fakeUnit = o.unit;
  await run(session.start());
  const server = await run(createServer("test").pipe(
    Effect.provideService(Session, session),
    Effect.provide(computerLayer({ storeDir: () => join(home, "projects"), soundsDir: () => join(home, "sounds") })),
  ));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(a);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    const text = r.content.map((c) => c.text).join("\n");
    let data: any = null;
    try { data = JSON.parse(r.content[0]!.text); } catch {}
    return { text, data, isError: !!r.isError };
  };
  return { session, client, call, home };
}

/** For afterAll, in each test file that connects. */
export async function closeAll() { for (const s of sessions.splice(0)) await run(s.close()); }
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
