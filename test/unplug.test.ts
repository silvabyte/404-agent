/** The 404 can be unplugged or turned off at any moment. 404-agent says so, and carries on when it's back, with no restart. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { encodeWav } from "../src/audio/pcm";
import { LiveSession, Session } from "../src/live/session";
import { localClient } from "../src/mcp/local";
import { computerLayer, createServer } from "../src/mcp/server";
import { PluggedUnit } from "./plugged";
import { open, run } from "./run";
import { pause, until } from "./wait";

setDefaultTimeout(30_000);
const tmp = mkdtempSync(join(tmpdir(), "404-agent-unplug-"));
const cleanup: Array<() => Promise<void>> = [];
afterAll(async () => { await Promise.all(cleanup.map((c) => c())); });

/** The tools, on a 404 that isn't plugged in yet. */
async function setup(firmware: "stock" | "auto" = "stock") {
  const home = mkdtempSync(join(tmp, "h-"));
  const folder = (d: string) => { const p = join(home, d); mkdirSync(p, { recursive: true }); return p; };
  const unit = new PluggedUnit(folder("dev"));
  const logged: string[] = [];
  const session = new LiveSession({
    firmware, midiMap: { mode: "A" }, port: unit.serial, midi: unit.midi, log: (m) => logged.push(m),
    patternsDir: () => folder("patterns"), historyDir: () => join(home, "history"),
  });
  const { value: client, close } = await open(Effect.flatMap(createServer("test"), (s) => localClient(s, "test")).pipe(
    Effect.provideService(Session, session),
    Effect.provide(computerLayer({ storeDir: () => folder("projects"), soundsDir: () => folder("sounds") })),
  ));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await run(client.callTool(name, args)), text = r.content.map((c) => c.text ?? "").join("\n");
    let data: any = null;
    try { data = JSON.parse(r.content[0]!.text!); } catch {}
    return { text, data, isError: !!r.isError };
  };
  // Unplugged first: letting go of a 404 that's there takes seconds.
  cleanup.push(async () => { await unit.unplug(); await close(); await run(session.close()); unit.end(); });
  /** Wait for connection events after `since`, without making a call that could itself reconnect. */
  const connection = async (since: number, ...states: string[]) => {
    const seen = () => session.events.since(since, { types: ["connection"] }).map((e) => (e as { state: string }).state);
    await until(() => states.every((s) => seen().includes(s)), () => `${states.join(", ")}, got: ${seen().join(", ") || "nothing"}`);
  };
  return { unit, session, call, connection, home, folder, logged };
}
const BOTH = ["serial-connected", "midi-connected"], LOST = ["serial-lost", "midi-lost"];

test.concurrent.each([
  ["just after the port opens", 100],
  ["later, before the first message", 250],
])("unplugged while connecting, %s: it connects once it's back", async (_when, ms) => {
  const { unit, session, call, connection } = await setup("auto");
  await unit.plug();
  const starting = run(session.start());
  await pause(ms);
  await unit.unplug();
  await starting;
  expect((await call("read_pad", { pad: "A1" })).text).toContain("isn't connected");
  const cursor = session.events.cursor;
  await unit.plug();
  await connection(cursor, ...BOTH);
  expect((await call("read_pad", { pad: "A1" })).data.name).toBe("KICK DUSTY");
});

test.concurrent("unplugged while it's being asked what it is: it connects once it's back", async () => {
  const { unit, session, call, connection } = await setup("auto");
  await unit.plug();
  const pulled = unit.unplugAfter(1);
  await run(session.start());
  await pulled;
  const cursor = session.events.cursor;
  await unit.plug();
  await connection(cursor, ...BOTH);
  expect((await call("read_pad", { pad: "A1" })).data.name).toBe("KICK DUSTY");
});

test.concurrent("turned on after 404-agent started, then turned off and on: an agent that only listens hears pads each time", async () => {
  const { unit, session, call, connection, logged } = await setup();
  await run(session.start());
  for (let time = 0; time < 2; time++) {
    const cursor = session.events.cursor;
    await unit.plug();
    await connection(cursor, ...BOTH);
    const heard = call("events", { since: session.events.cursor, waitMs: 5000, types: ["pad"] });
    await unit.hit(1);
    expect((await heard).text).toMatch(/ A2 \d+/);
    await unit.unplug();
    await connection(cursor, ...LOST);
  }
  // Off for a while: it keeps looking, without saying so each time.
  const lines = logged.length;
  await pause(4500);
  expect(logged.length - lines).toBeLessThan(3);
});

test.concurrent("unplugged while an agent waits for an answer: it's told at once, not at the timeout", async () => {
  const { unit, session, call, connection } = await setup();
  await unit.plug();
  await run(session.start());
  await connection(0, ...BOTH);
  await unit.mute(true);
  // The unit gets 30 s for this one. After that the answer would be that it timed out.
  const asked = run(session.client!.padOperation("truncate", 0)).then(() => "done", (e: Error) => e.message);
  await pause(200);
  await unit.unplug();
  expect(await asked).toContain("unplugged or turned off");
  await unit.mute(false);
  await unit.plug();
  await connection(session.events.cursor, ...BOTH);
  expect((await call("read_pad", { pad: "A1" })).isError).toBe(false);
});

test.concurrent("unplugged halfway through loading a sample: the load fails, and undo puts the old sound back", async () => {
  const { unit, session, call, connection, home } = await setup();
  await unit.plug();
  await run(session.start());
  await connection(0, ...BOTH);
  const file = join(home, "long.wav");
  writeFileSync(file, encodeWav({ rate: 48000, channels: 1, samples: new Int16Array(480_000).fill(1000) }));
  const before = (await call("read_pad", { pad: "A1" })).data, cursor = session.events.cursor;
  const pulled = unit.unplugAfter(300_000);
  const load = await call("load_sample", { pad: "A1", file });
  await pulled;
  expect(load.isError).toBe(true);
  expect(load.text).toContain("unplugged or turned off");
  await unit.plug();
  await connection(cursor, ...BOTH);
  expect((await call("changes")).data.undo[0].label).toContain("failed part-way");
  expect((await call("undo")).isError).toBe(false);
  expect((await call("read_pad", { pad: "A1" })).data).toEqual(before);
});

test.concurrent("unplugged while a pattern plays: playback ends, and it can play again once it's back", async () => {
  const { unit, session, call, connection } = await setup();
  await unit.plug();
  await run(session.start());
  await connection(0, ...BOTH);
  const long = { notes: [{ step: 0, pad: "A1" }], bars: 4, bpm: 60, loops: 4 };
  await call("play_pattern", long);
  const cursor = session.events.cursor;
  await unit.unplug();
  await connection(cursor, ...LOST);
  expect(session.playing).toBe(false);
  expect((await call("trigger_pads", { hits: [{ pad: "A1" }] })).isError).toBe(true);
  await unit.plug();
  await connection(cursor, ...BOTH);
  expect((await call("play_pattern", long)).isError).toBe(false);
  expect((await call("stop_playback")).data).toEqual({ stopped: true });
});

test.concurrent("unplugged during a snapshot: the last one is still whole", async () => {
  const { unit, session, call, connection, folder } = await setup();
  await unit.plug();
  await run(session.start());
  await connection(0, ...BOTH);
  expect((await call("snapshot")).isError).toBe(false);
  const project = join(folder("projects"), "PROJECT_01"), files = readdirSync(project, { recursive: true }).sort(), readme = readFileSync(join(project, "README.md"), "utf8");
  const pulled = unit.unplugAfter(600);
  expect((await call("snapshot", { withSamples: true })).isError).toBe(true);
  await pulled;
  expect(readdirSync(project, { recursive: true }).sort()).toEqual(files);
  expect(readFileSync(join(project, "README.md"), "utf8")).toBe(readme);
});

test.concurrent("once 404-agent has let go of the 404, plugging it in doesn't make it take it back", async () => {
  const { unit, session } = await setup();
  await run(session.start());
  await run(session.close());
  const cursor = session.events.cursor;
  await unit.plug();
  // Windows can't say whether a pipe is there without opening it.
  if (process.platform !== "win32") expect(existsSync(unit.serial)).toBe(true);
  await pause(2500);
  expect(session.events.since(cursor)).toEqual([]);
  expect(session.client).toBeNull();
});
