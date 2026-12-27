/** The MCP server, driven by a real MCP client over an in-memory transport, against the simulated unit. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { LiveSession, encodeMidi } from "../src/live/session";
import { createServer } from "../src/mcp/server";
import type { FirmwareMode } from "../src/device/safety";

const tmp = mkdtempSync(join(tmpdir(), "404-agent-mcp-"));
const sessions: LiveSession[] = [];

async function connect(o: { firmware?: FirmwareMode | "auto"; allowWrites?: boolean; doomosWrites?: boolean; fake?: boolean } = {}) {
  const home = mkdtempSync(join(tmp, "h-"));
  const session = new LiveSession({
    fake: o.fake ?? true,
    firmware: o.firmware ?? "stock",
    midiMap: { mode: "A" },
    allowWrites: !!o.allowWrites,
    allowDoomosPatternWrites: !!o.doomosWrites,
    // Never pick up real hardware during tests.
    port: "/nonexistent/sp404-test",
    midi: "/nonexistent/sp404-test-midi",
    log: () => {},
    patternsDir: () => { const d = join(home, "patterns"); mkdirSync(d, { recursive: true }); return d; },
  });
  sessions.push(session);
  await session.start();
  const server = createServer(session, { version: "test", storeDir: () => join(home, "projects") });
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

afterAll(async () => { for (const s of sessions) await s.close(); });

describe("mcp server", () => {
  test("exposes primitives, a guide and starter prompts (no built-in coach)", async () => {
    const { client, call } = await connect({ firmware: "doomos" });
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ["status", "events", "analyze_playing", "capture_playing", "trigger_pads", "play_pattern", "stop_playback", "send_midi", "read_pattern", "write_pattern", "snapshot"]) expect(tools).toContain(t);
    expect(tools.some((t) => /coach|tip|review/.test(t))).toBe(false);
    expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(["coach", "jam", "produce", "teach"]);
    const g = await client.readResource({ uri: "sp404://guide" });
    const text = (g.contents[0] as { text: string }).text;
    expect(text).toContain("Firmware: doomos");
    expect(text).toContain("SHIFT + pad 1 toggles FIXED VELOCITY");
    const st = (await call("status")).data;
    expect(st.connection.simulated).toBe(true);
    expect(st.project).toMatchObject({ name: "DEMO BEAT", tempo: 88, nonStockData: ["FAKE_DOOMOS_DATA.DAT"] });
    expect(st.writes.enabled).toBe(false);
  });

  test("live: long-poll sees named pad hits; analysis and capture measure them", async () => {
    const { session, call } = await connect();
    const start = (await call("status")).data.eventCursor;
    session.fake!.startPlayer(120);
    const ev = await call("events", { since: start, waitMs: 3000, types: ["pad"] });
    expect(ev.text).toMatch(/"type":"pad","pad":"A[123]","name":"(KICK DUSTY|SNARE CRACK|HAT CLOSED)","velocity":100/);
    const cursor = Number(/cursor: (\d+)/.exec(ev.text)![1]);
    expect(cursor).toBeGreaterThan(start);
    await Bun.sleep(5000);
    session.fake!.stopPlayer();
    const a = await call("analyze_playing", { seconds: 6 });
    expect(Math.abs(a.data.tempo.bpm - 120)).toBeLessThan(2);
    expect(a.data.timing.outlier).toMatchObject({ pad: "A3", name: "HAT CLOSED" });
    expect(a.data.dynamics.allSameVelocity).toBe(true);
    expect(a.text).toContain("Transcription (16th grid)");
    const c = await call("capture_playing", { seconds: 6, bpm: 120, name: "take1" });
    expect(c.isError).toBe(false);
    expect(c.data.notes.length).toBeGreaterThan(10);
    expect(existsSync(c.data.files.bin) && existsSync(c.data.files.mid)).toBe(true);
    // nothing new since the cursor? a short wait returns empty
    const quiet = await call("events", { since: (await call("status")).data.eventCursor, waitMs: 100 });
    expect(quiet.text).toContain("events: 0");
  }, 20000);

  test("play: pads, patterns and MIDI reach the unit and show up as agent events", async () => {
    const { session, call } = await connect();
    const fake = session.fake!;
    expect((await call("trigger_pads", { hits: [{ pad: "A9", velocity: 90 }, { pad: "A10", atMs: 30 }] })).data).toEqual({ played: 2 });
    expect(fake.padsPlayedByHost).toEqual([8, 9]);

    const p = await call("play_pattern", { notes: [{ step: 0, pad: "A1" }, { step: 4, pad: "A2" }], bars: 1, bpm: 240, loops: 1 });
    expect(p.data).toMatchObject({ playing: "2 notes", bpm: 240, loops: 1, seconds: 1 });
    expect((await call("status")).data.playback).toBe("2 notes");
    await Bun.sleep(1300);
    expect(fake.padsPlayedByHost).toEqual([8, 9, 0, 1]);
    expect((await call("status")).data.playback).toBeNull();

    await call("play_pattern", { slot: "A1", loops: 8 });
    expect((await call("stop_playback")).data).toEqual({ stopped: true });
    expect((await call("stop_playback")).data).toEqual({ stopped: false });

    const before = fake.midiReceived.length;
    expect((await call("send_midi", { messages: [{ type: "cc", channel: 1, controller: 16, value: 64 }, { type: "start" }] })).data).toEqual({ sent: 2 });
    expect(fake.midiReceived.slice(before).map((b) => [...b])).toEqual([[0xb0, 16, 64], [0xfa]]);
    expect((await call("send_midi", { messages: [{ type: "cc", channel: 17, controller: 1, value: 1 }] })).isError).toBe(true);

    const agent = await call("events", { since: 0, types: ["agent"] });
    for (const a of ["trigger", "playback-started", "playback-ended", "playback-stopped", "midi"]) expect(agent.text).toContain(`"action":"${a}"`);
  }, 15000);

  test("reads: project, patterns and files", async () => {
    const { call } = await connect();
    const pr = (await call("project")).data;
    expect(pr.pads).toContainEqual({ pad: "A1", name: "KICK DUSTY" });
    expect(pr.patterns).toEqual([{ slot: "A1", bars: 1, notes: 12 }, { slot: "A2", bars: 2, notes: 2 }]);
    const rp = await call("read_pattern", { slot: "A1" });
    expect(rp.data.notes[0]).toEqual({ step: 0, pad: "A1", velocity: 127, lengthSteps: 1 });
    expect(rp.text).toContain("A2  SNARE CRACK  |.... x... .... x...|");
    expect((await call("read_pattern", { slot: "J16" })).isError).toBe(true);
    expect((await call("list_files", { path: "ROLAND/SP-404MKII/PROJECT_01" })).data.entries.map((e: any) => e.name)).toContain("PADCONF.BIN");
  });

  test("writes are the human's call: off by default, refused under DOOM OS, firmware never", async () => {
    const notes = [{ step: 0, pad: "A1" }, { step: 8, pad: "A2", velocity: 70 }];
    const off = await connect();
    const r1 = await off.call("write_pattern", { slot: "A5", bars: 1, notes });
    expect(r1.isError).toBe(true);
    expect(r1.text).toContain("--allow-writes");
    expect(off.session.fake!.writesSeen).toEqual([]);

    const doom = await connect({ firmware: "doomos", allowWrites: true });
    const r2 = await doom.call("write_pattern", { slot: "A5", bars: 1, notes });
    expect(r2.isError).toBe(true);
    expect(r2.text).toContain("DOOM OS");

    const on = await connect({ allowWrites: true });
    const r3 = await on.call("write_pattern", { slot: "A5", bars: 1, notes });
    expect(r3.isError).toBe(false);
    expect(r3.data.wrote).toBe("ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN");
    expect((await on.call("read_pattern", { slot: "A5" })).data.notes).toEqual([
      { step: 0, pad: "A1", velocity: 110, lengthSteps: 1 },
      { step: 8, pad: "A2", velocity: 70, lengthSteps: 1 },
    ]);
    // Firmware-named import targets are refused even with writes on.
    const fw = join(on.home, "SP404MKII_APP1.wav");
    writeFileSync(fw, new Uint8Array(16));
    const r4 = await on.call("import_audio", { path: fw });
    expect(r4.isError).toBe(true);
    expect(r4.text).toContain("never writing firmware");
    const wav = join(on.home, "loop.wav");
    writeFileSync(wav, new Uint8Array(64));
    expect((await on.call("import_audio", { path: wav })).data).toEqual({ wrote: "SD:IMPORT/loop.wav" });
  });

  test("snapshot and history go to the local git store", async () => {
    const { call } = await connect({ firmware: "doomos" });
    const s = (await call("snapshot")).data;
    expect(s.nonStockData).toEqual(["FAKE_DOOMOS_DATA.DAT"]);
    expect(s.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect((await call("history")).text).toContain("PROJECT_01: snapshot");
  });

  test("without a unit the server still runs and says what's missing", async () => {
    const { call } = await connect({ fake: false });
    const st = (await call("status")).data;
    expect(st.connection).toEqual({ serial: null, midi: null, simulated: false });
    const r = await call("project");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Unit unavailable");
    expect((await call("trigger_pads", { hits: [{ pad: "A1" }] })).text).toContain("MIDI port");
  });
});

test("encodeMidi validates ranges", () => {
  expect([...encodeMidi({ type: "note_on", channel: 10, note: 36, velocity: 100 })]).toEqual([0x99, 36, 100]);
  expect([...encodeMidi({ type: "program_change", channel: 1, program: 5 })]).toEqual([0xc0, 5]);
  expect(() => encodeMidi({ type: "cc", channel: 1, controller: 128, value: 0 })).toThrow();
});
