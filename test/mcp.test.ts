/** The MCP server, driven by a real MCP client over an in-memory transport, against the simulated unit. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeMidi } from "../src/live/session";
import { encodeWav } from "../src/audio/pcm";
import { closeAll, connect, tmp } from "./agent";
import { onClock } from "./clock";
import { run } from "./run";
import { until } from "./wait";

afterAll(closeAll);

describe("mcp server", () => {
  test("exposes primitives, a guide and starter prompts (no built-in coach)", async () => {
    const { client, call } = await connect({ firmware: "doomos" });
    const tools = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ["status", "events", "analyze_playing", "capture_playing", "trigger_pads", "play_pattern", "stop_playback", "send_midi", "read_pattern", "write_pattern", "snapshot",
      "load_sample", "make_sound", "export_sample", "read_pad", "set_pad", "pad_action", "move_pad", "set_project", "set_effect", "write_file", "delete_file", "undo", "redo", "changes"]) expect(tools).toContain(t);
    expect(tools.some((t) => /^(coach|tips?|review|generate)/.test(t))).toBe(false);
    expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(["coach", "jam", "practice", "produce", "teach"]);
    const page = async (uri: string) => ((await client.readResource({ uri })).contents[0] as { text: string }).text;
    expect(await page("sp404://guide")).toContain("Firmware: doomos");
    expect(await page("sp404://guide/doom-os")).toContain("SHIFT + pad 1 toggles FIXED VELOCITY");
    // The first page leads to all the others.
    const pages = (await client.listResources()).resources.map((r) => r.uri).filter((uri) => uri !== "sp404://guide");
    expect(pages.length).toBeGreaterThan(0);
    for (const uri of pages) expect(await page("sp404://guide")).toContain(`${uri}:`);
    const st = (await call("status")).data;
    expect(st.connection.simulated).toBe(true);
    expect(st.project).toMatchObject({ name: "DEMO BEAT", tempo: 88, nonStockData: ["FAKE_DOOMOS_DATA.DAT"] });
    expect(st.history).toMatchObject({ undoDepth: 0, redoDepth: 0 });
    expect(st.writes).toBeUndefined();
  });

  test("live: long-poll sees named pad hits", () => onClock(async (clock) => {
    const { session, call } = await connect();
    const start = (await call("status")).data.eventCursor;
    session.fake!.startPlayer(120);
    const ev = await clock.until(call("events", { since: start, waitMs: 3000, types: ["pad"] }));
    expect(ev.text).toMatch(/pads: .*A1 KICK DUSTY/);
    expect(ev.text).toMatch(/\d\.\d\d A[123] 100/);
    const cursor = Number(/cursor: (\d+)/.exec(ev.text)![1]);
    expect(cursor).toBeGreaterThan(start);
    session.fake!.stopPlayer();
    // nothing new since the cursor? a short wait returns empty
    const quiet = await clock.until(call("events", { since: (await call("status")).data.eventCursor, waitMs: 100 }));
    expect(quiet.text).toContain("events: 0");
  }));

  test("analysis and capture measure a take played on the unit", () => onClock(async (clock) => {
    const { session, call } = await connect();
    session.fake!.startPlayer(120);
    await clock.pass(5000);
    session.fake!.stopPlayer();
    const a = await call("analyze_playing", { seconds: 30 });
    expect(Math.abs(a.data.tempo.bpm - 120)).toBeLessThan(2);
    expect(a.data.timing.outlier).toMatchObject({ pad: "A3", name: "HAT CLOSED" });
    // The simulated player rushes its hats by 18 ms, give or take its looseness (4 ms).
    expect(Math.abs(a.data.timing.outlier.diffMs + 18)).toBeLessThan(4);
    expect(a.data.dynamics.allSameVelocity).toBe(true);
    expect(a.text).toContain("Transcription (16th grid)");
    const c = await call("capture_playing", { seconds: 30, bpm: 120, name: "take1" });
    expect(c.isError).toBe(false);
    expect(c.text).toMatch(/A3  HAT CLOSED   \|/);
    // The take goes onto the unit exactly as captured, without the agent typing it out.
    expect((await clock.until(call("write_pattern", { slot: "C1", file: c.data.files.bin }))).isError).toBe(false);
    const taken = (await call("capture_playing", { seconds: 30, bpm: 120, name: "take1", notes: true })).data.notes;
    expect(taken.length).toBeGreaterThan(10);
    expect((await call("read_pattern", { slot: "C1", notes: true })).data.notes).toEqual(taken);
    expect((await call("write_pattern", { slot: "C1", file: c.data.files.bin, grid: "A1 |x... x... x... x...|" })).text).toContain("file is a whole pattern");
    expect(existsSync(c.data.files.bin) && existsSync(c.data.files.mid)).toBe(true);
  }));

  test("play: pads, patterns and MIDI reach the unit and show up as agent events", () => onClock(async (clock) => {
    const { session, call } = await connect();
    const fake = session.fake!;
    expect((await clock.until(call("trigger_pads", { hits: [{ pad: "A9", velocity: 90 }, { pad: "A10", atMs: 30 }] }))).data).toEqual({ played: 2 });
    expect(fake.padsPlayedByHost).toEqual([8, 9]);

    const p = await call("play_pattern", { notes: [{ step: 0, pad: "A1" }, { step: 4, pad: "A2" }], bars: 1, bpm: 240, loops: 1 });
    expect(p.data).toMatchObject({ playing: "2 notes", bpm: 240, loops: 1, seconds: 1 });
    expect((await call("status")).data.playback).toBe("2 notes");
    await clock.pass(990);
    expect((await call("status")).data.playback).toBe("2 notes");
    await clock.pass(20);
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
  }));

  test("reads: project, patterns and files", async () => {
    const { call } = await connect();
    const pr = (await call("project")).data;
    expect(pr.pads.A1).toBe("KICK DUSTY");
    expect(pr.patterns).toEqual({ A1: "1 bar(s), 12 notes", A2: "2 bar(s), 2 notes" });
    expect((await call("project", { bank: "B" })).data).toMatchObject({ pads: {}, patterns: {} });
    const rp = await call("read_pattern", { slot: "A1", notes: true });
    expect(rp.data.notes[0]).toEqual({ step: 0, pad: "A1", velocity: 127 });
    expect(rp.text).toMatch(/A2  SNARE CRACK  \|\.{4} [xXo1-9]\.{3} \.{4} [xXo1-9]\.{3}\|/);
    // Notes only when asked for.
    expect((await call("read_pattern", { slot: "A1" })).data.notes).toBeUndefined();
    expect((await call("read_pattern", { slot: "J16" })).isError).toBe(true);
    expect((await call("list_files", { path: "ROLAND/SP-404MKII/PROJECT_01" })).data.files["PADCONF.BIN"]).toBeGreaterThan(0);
  });

  test("writes are on by default, versioned, and undo/redo put the old state back", async () => {
    const notes = [{ step: 0, pad: "A1" }, { step: 8, pad: "A2", velocity: 70 }];
    const { call, session } = await connect({ firmware: "doomos" });
    const fake = session.fake!;
    const before = [...fake.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN")!];

    const w = await call("write_pattern", { slot: "A1", bars: 1, notes });
    expect(w.isError).toBe(false);
    expect(w.data.change).toMatch(/^#1 \(commit [0-9a-f]+/);
    expect(w.data.notes[0]).toContain("DOOM OS");
    expect((await call("read_pattern", { slot: "A1", notes: true })).data.notes).toEqual([{ step: 0, pad: "A1", velocity: 110 }, notes[1]]);
    const w2 = await call("write_pattern", { slot: "A5", bars: 1, notes });
    expect(w2.data.change).toMatch(/^#2 /);

    const u = await call("undo", { steps: 2 });
    expect(u.data.undone.map((x: any) => x.id)).toEqual([2, 1]);
    expect(fake.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN")).toBe(false); // created, so undo removes it
    expect([...fake.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN")!]).toEqual(before);
    expect(fake.status.project).toBe(0); // reload dance went back to the project
    const r = await call("redo");
    expect(r.data.redone[0].id).toBe(1);
    expect((await call("read_pattern", { slot: "A1" })).text).toContain("2 note(s)");
    const ch = await call("changes");
    expect(ch.data).toMatchObject({ undoDepth: 1, redoDepth: 1 });
    expect(ch.text).toContain("write pattern A1 in project 1");
    expect((await call("undo", { steps: 5 })).data.undone.length).toBe(1);
    expect((await call("undo")).text).toBe("nothing to undo");
  });

  test("firmware and bootloader files are the one hard block", async () => {
    const { call, session, home } = await connect();
    const fw = join(home, "SP404MKII_APP1.wav");
    writeFileSync(fw, new Uint8Array(16));
    for (const [tool, args] of [
      ["import_audio", { path: fw }],
      ["write_file", { path: "SD:SP404MKII_APP1.bin", text: "x" }],
      ["write_file", { path: "SD:SP404MKII_APP1W.bin", text: "x" }],
      ["delete_file", { path: "SD:SP404MKII_APP0.bin" }],
      ["write_file", { path: "QSPI.bin", text: "x" }],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("firmware");
    }
    expect(session.fake!.writesSeen).toEqual([]);
    expect((await call("changes")).data.undoDepth).toBe(0);
    const wav = join(home, "loop.wav");
    writeFileSync(wav, new Uint8Array(64));
    expect((await call("import_audio", { path: wav })).data.wrote).toBe("SD:IMPORT/loop.wav");
  });

  test("sounds: synthesise onto a pad, set it up, process and reload, then undo it all", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const kick = { seconds: 0.4, layers: [{ wave: "sine", freq: 160, freqEnd: 45, sweepMs: 80, decayMs: 120 }, { wave: "noise", gain: 0.3, decayMs: 8, highpassHz: 3000 }] };
    const l = await call("load_sample", { pad: "A5", synth: kick, name: "808 KICK", settings: { level: 100, pitchCoarse: -2, oneShot: true, busFx: "bus1" } });
    expect(l.isError).toBe(false);
    expect(l.data.settings).toMatchObject({ empty: false, name: "808 KICK", level: 100, pitchCoarse: -2, oneShot: true, gate: false, busFx: "bus1", lengthFrames: 19200, channels: 1 });
    expect(fake.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-05.SMP")!.length).toBe(512 + 19200 * 2);
    expect((await call("project")).data.pads.A5).toBe("808 KICK");

    const s = await call("set_pad", { pad: "A5", settings: { level: 64, chops: [4800, 9600], playMode: "reverse" } });
    expect(s.data.settings).toMatchObject({ level: 64, chops: [4800, 9600], playMode: "reverse" });
    expect((await call("read_pad", { pad: "A5" })).data).toMatchObject({ pad: "A5", level: 64 });

    const ex = await call("export_sample", { pad: "A5" });
    expect(ex.data).toMatchObject({ seconds: 0.4, channels: 1 });
    const made = await call("make_sound", { name: "tone", synth: { seconds: 0.25, layers: [{ wave: "saw", freq: 110, lowpassHz: 800, decayMs: 200 }], stereo: true } });
    expect(made.data).toMatchObject({ seconds: 0.25, channels: 2 });
    const l2 = await call("load_sample", { pad: "A5", file: made.data.path });
    expect(l2.data.settings).toMatchObject({ name: "tone", level: 64, playMode: "reverse", channels: 2, lengthFrames: 12000 }); // a replaced pad keeps its settings

    const diff = await call("changes", { id: 2 });
    expect(diff.text).toContain('"level": 64');

    // Undo all three: the pad goes back to empty and its sample file is gone.
    await call("undo", { steps: 3 });
    expect((await call("read_pad", { pad: "A5" })).data.empty).toBe(true);
    expect(fake.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-05.SMP")).toBe(false);
    // Redo the first: the synthesised kick and its settings come back.
    await call("redo");
    expect((await call("read_pad", { pad: "A5" })).data).toMatchObject({ name: "808 KICK", level: 100, oneShot: true, lengthFrames: 19200 });
  }, 20000);

  test("pad actions, moves and project settings undo cleanly", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const smp = (p: number) => fake.files.get(`dev:ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-0${p}.SMP`);
    const a3 = [...smp(3)!];
    await call("set_pad", { pad: "A3", settings: { start: 2400, end: 7200 } });
    const t = await call("pad_action", { pad: "A3", action: "truncate" });
    expect(t.data.settings).toMatchObject({ lengthFrames: 4800, start: 0, end: 4800 });
    await call("undo");
    expect([...smp(3)!]).toEqual(a3);
    expect((await call("read_pad", { pad: "A3" })).data).toMatchObject({ lengthFrames: 14400, start: 2400, end: 7200 });

    const m = await call("move_pad", { from: "A1", to: "A2" });
    expect(m.data.mode).toBe("exchange");
    expect((await call("read_pad", { pad: "A1" })).data.name).toBe("SNARE CRACK");
    await call("pad_action", { pad: "A2", action: "delete" });
    expect((await call("read_pad", { pad: "A2" })).data.empty).toBe(true);
    await call("undo", { steps: 2 });
    expect((await call("read_pad", { pad: "A1" })).data).toMatchObject({ name: "KICK DUSTY", lengthFrames: 4800 });
    expect((await call("read_pad", { pad: "A2" })).data).toMatchObject({ name: "SNARE CRACK", lengthFrames: 9600 });

    const p = await call("set_project", { tempo: 96, banks: [{ bank: "C", volume: 90, protect: true }], name: "LATE NIGHT" });
    expect(p.data.settings).toMatchObject({ tempo: 96, name: "LATE NIGHT" });
    expect(p.data.settings.banks.C).toMatchObject({ volume: 90, protect: true });
    expect((await call("status")).data.project).toMatchObject({ tempo: 96 });
    await call("undo");
    expect((await call("project")).data).toMatchObject({ name: "DEMO BEAT", tempo: 88 });

    // Another project: the server switches there for the change and comes back.
    await call("load_sample", { pad: "B1", project: 2, synth: { seconds: 0.1, layers: [{ wave: "noise", decayMs: 20 }] }, name: "HAT" });
    expect(fake.status.project).toBe(0);
    expect((await call("read_pad", { pad: "B1", project: 2 })).data.name).toBe("HAT");
  }, 20000);

  test("hand edits on the unit are kept as a sync commit before undo", async () => {
    const { call, session } = await connect();
    await call("set_pad", { pad: "A1", settings: { level: 50 } });
    // The human turns the pad's level on the unit itself.
    await run(session.client!.setParams(0, [{ id: 0x69, value: 77 }]));
    const u = await call("undo");
    expect(u.data.undone[0].warnings.join(" ")).toContain("changed on the unit since");
    expect((await call("read_pad", { pad: "A1" })).data.level).toBe(127);
    expect((await call("changes")).text).toContain("sync: unit state before undo #1");
    // A hand edit picked up before a new change is reported, and recorded as its own commit.
    await run(session.client!.setParams(0, [{ id: 0x69, value: 60 }]));
    const s = await call("set_pad", { pad: "A1", settings: { pitchFine: 10 } });
    expect(s.data.changedOnUnitBefore).toEqual(["pads/PROJECT_01/A1.json"]);
    expect((await call("changes")).text).toContain("sync: changed on the unit by hand");
    expect((await call("changes")).text).toContain("baseline: unit state before");
  });

  test("effects over MIDI CC are versioned with the values we set", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const n = fake.midiReceived.length;
    const e = await call("set_effect", { target: "bus1", effect: 12, on: true, ctrl: { "1": 100, "4": 20 } });
    expect(e.data).toMatchObject({ target: "bus1", midiChannel: 1, now: { effect: "SBF", effectNumber: 12, on: true, ctrl: { "1 INTERVAL": 100, "4": 20 } } });
    expect(fake.midiReceived.slice(n).map((b) => [...b])).toEqual([[0xb0, 83, 12], [0xb0, 19, 127], [0xb0, 16, 100], [0xb0, 80, 20]]);
    await call("set_effect", { target: "bus1", ctrl: { "1": 30 } });
    const m = fake.midiReceived.length;
    const u = await call("undo");
    expect(fake.midiReceived.slice(m).map((b) => [...b])).toContainEqual([0xb0, 16, 100]);
    expect(u.data.undone[0].warnings).toBeUndefined();
    const u2 = await call("undo");
    expect(u2.data.undone[0].warnings.join(" ")).toContain("no known value");
  });

  test("effects by name, per target, from the manual's CC 83 tables", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const n = fake.midiReceived.length;
    const r = await call("set_effect", { target: "bus3", effect: "sx reverb", ctrl: { "2": 64 } });
    expect(r.data.now).toEqual({ effect: "SX Reverb", effectNumber: 37, ctrl: { "2 TONE": 64 } });
    expect(fake.midiReceived.slice(n).map((b) => [...b])).toEqual([[0xb2, 83, 37], [0xb2, 17, 64]]);
    expect((await call("set_effect", { target: "input", effect: "Vocoder" })).data.now.effectNumber).toBe(2);
    expect((await call("set_effect", { target: "bus2", effect: "off" })).data.now).toEqual({ effect: "OFF", effectNumber: 0 });
    expect((await call("set_effect", { target: "bus2", effect: 22 })).data.now.effect).toBe("Reverb");
    const wrong = await call("set_effect", { target: "bus1", effect: "Isolator" });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("available on bus3, bus4");
    expect((await call("set_effect", { target: "input", effect: 40 })).text).toContain("unused");
    const list = await call("list_effects", { target: "bus1" });
    expect(list.text).toContain("1 Direct FX1");
    expect(list.text).toContain("42 DJFX Delay (CTRL 1-3: LENGTH, TIME, LOOP SW)");
    expect(list.text).not.toContain("Isolator");
    expect((await call("list_effects")).text).toMatch(/bus3, bus4:[\s\S]*8 Isolator[\s\S]*input:[\s\S]*1 Auto Pitch/);
  });

  test("analyze a pad's sample, chop it at its transients, undo", async () => {
    const { call, home } = await connect();
    // Four kicks, one per beat at 120 BPM: a one-bar loop of 2 s.
    const n = 96000, at = [0, 24000, 48000, 72000];
    const samples = new Int16Array(n);
    for (const a of at) for (let i = 0; i < 9000; i++) samples[a + i] = Math.round(26000 * Math.sin((2 * Math.PI * 70 * i) / 48000) * Math.exp(-i / 2400));
    const wav = join(home, "loop.wav");
    writeFileSync(wav, encodeWav({ rate: 48000, channels: 1, samples }));
    expect((await call("load_sample", { pad: "B1", file: wav, name: "LOOP" })).isError).toBe(false);
    const a = await call("analyze_sample", { pad: "B1" });
    expect(a.data).toMatchObject({ seconds: 2, frames: 96000, channels: 1, transients: 4, tempo: { bpm: 120, beats: 4, from: "loop-length" } });
    const chop = await call("chop_pad", { pad: "B1", slices: 4 });
    expect(chop.isError).toBe(false);
    expect(chop.data.chops).toHaveLength(4);
    chop.data.chops.forEach((f: number, i: number) => expect(Math.abs(f - at[i]!)).toBeLessThanOrEqual(64));
    expect((await call("read_pad", { pad: "B1" })).data.chops).toEqual(chop.data.chops);
    expect((await call("chop_pad", { pad: "B1", slices: 8, mode: "equal" })).data.chops).toEqual([0, 12000, 24000, 36000, 48000, 60000, 72000, 84000]);
    await call("undo", { steps: 2 });
    expect((await call("read_pad", { pad: "B1" })).data.chops).toEqual([]);
    expect((await call("analyze_sample", { file: wav })).data.transients).toBe(4);
    expect((await call("chop_pad", { pad: "J16", slices: 4 })).isError).toBe(true);
  });

  test("a pad's audio is read from the unit once, until it changes", async () => {
    const { session, call, home } = await connect();
    const samples = new Int16Array(96000).map((_, i) => Math.round(12000 * Math.sin(i / 7) * Math.exp(-(i % 24000) / 3000)));
    const wav = join(home, "long.wav");
    writeFileSync(wav, encodeWav({ rate: 48000, channels: 1, samples }));
    await call("load_sample", { pad: "B2", file: wav });
    // How much of the sample the unit sent. A whole read is what takes 20 s on the real one; a glance at its start is fine.
    const readsBy = async (name: string, args: Record<string, unknown>) => {
      const n = session.fake!.bytesRead;
      await call(name, args);
      return Math.floor((session.fake!.bytesRead - n) / (samples.length * 2));
    };
    expect(await readsBy("analyze_sample", { pad: "B2" })).toBe(1);
    expect(await readsBy("analyze_sample", { pad: "B2" })).toBe(0);
    await call("chop_pad", { pad: "B2", slices: 4 });
    expect(await readsBy("export_sample", { pad: "B2" })).toBe(0);
    // A change to the audio through the server reads it again.
    await call("pad_action", { pad: "B2", action: "emphasis" });
    expect(await readsBy("analyze_sample", { pad: "B2" })).toBe(1);
    // So does a hand edit on the unit that keeps the size.
    const fake = session.fake!;
    const key = [...fake.files.keys()].find((k) => k.endsWith("BANK2-02.SMP"))!;
    const edited = fake.files.get(key)!.slice();
    for (let i = 600; i < 800; i++) edited[i] = 0;
    fake.files.set(key, edited);
    expect(await readsBy("analyze_sample", { pad: "B2" })).toBe(1);
    expect(await readsBy("analyze_sample", { pad: "B2" })).toBe(0);
  });

  test("practice drill: compare live playing with a target pattern", () => onClock(async (clock) => {
    const { session, call } = await connect();
    session.fake!.startPlayer(120);
    await clock.pass(4300);
    session.fake!.stopPlayer();
    // The target puts the second kick on step 8; the simulated player plays it on step 10.
    const notes = [
      { step: 0, pad: "A1" }, { step: 8, pad: "A1" }, { step: 4, pad: "A2" }, { step: 12, pad: "A2" },
      ...[0, 2, 4, 6, 8, 10, 12, 14].map((step) => ({ step, pad: "A3", velocity: 80 })),
    ];
    const r = await call("compare_playing", { notes, bars: 1, bpm: 120, seconds: 30 });
    // listenSeconds waits for a take first, then measures that window.
    session.fake!.startPlayer(120);
    const t0 = clock.now();
    const heard = await clock.until(call("compare_playing", { notes, bars: 1, bpm: 120, listenSeconds: 2.5 }));
    session.fake!.stopPlayer();
    expect(clock.now() - t0).toBe(2500);
    expect(heard.data.loops).toBeGreaterThanOrEqual(1);
    expect(heard.data.loops).toBeLessThan(1.5);
    expect(r.isError).toBe(false);
    expect(r.data.tempoSource).toBe("given");
    expect(r.data.mostMissed[0]).toMatchObject({ step: 8, pad: "A1" });
    expect(r.data.extras[0]).toMatchObject({ step: 10, pad: "A1" });
    const kick = r.data.perPad.find((p: any) => p.pad === "A1"), snare = r.data.perPad.find((p: any) => p.pad === "A2"), hat = r.data.perPad.find((p: any) => p.pad === "A3");
    expect(snare.missed).toBe(0);
    expect(kick.missed).toBeGreaterThanOrEqual(2);
    expect(snare.meanOffsetMs - hat.meanOffsetMs).toBeGreaterThan(10);
    expect(r.text).toContain("X = hit every time");
    // A slot on the unit works as the target too; a missing one is an error.
    expect((await call("compare_playing", { slot: "J16", seconds: 6 })).text).toContain("has no pattern J16");
  }));

  test("play-along drill: count in with a click, then time the take against it", () => onClock(async (clock) => {
    const { session, call } = await connect();
    const notes = [{ step: 0, pad: "A1" }, { step: 4, pad: "A2" }, { step: 8, pad: "A1" }, { step: 12, pad: "A2" }, ...[2, 6, 10, 14].map((step) => ({ step, pad: "A3" }))];
    expect((await call("play_pattern", { notes, bars: 1, muted: true })).text).toContain("muted needs a click");
    expect((await call("play_pattern", { notes, bars: 1, muted: true, clickPad: "A4", countIn: 0 })).isError).toBe(true);
    expect((await call("play_pattern", { notes, bars: 1, countIn: 1 })).text).toContain("countIn need clickPad");
    // A plain click to play over.
    expect((await call("play_pattern", { notes: [], bars: 1, clickPad: "A4", click: true, countIn: 0 })).data).toMatchObject({ playing: "click", next: expect.stringContaining("analyze_playing") });
    await call("stop_playback");
    const host = session.fake!.padsPlayedByHost;
    host.length = 0;
    const r = await call("play_pattern", { notes, bars: 1, bpm: 120, loops: 2, clickPad: "A4", muted: true });
    expect(r.data).toMatchObject({ bpm: 120, loops: 2, seconds: 6, countInSeconds: 2, next: "To score the take: compare_playing with listenSeconds 7" });
    // The person comes in on the one after the count-in, 20 ms behind the click, and plays two loops.
    for (const loop of [0, 1]) for (const n of notes) {
      clock.in(2000 + (loop * 16 + n.step) * 125 + 20, () => session.fake!.hit(n.pad === "A1" ? 0 : n.pad === "A2" ? 1 : 2));
    }
    // Two warm-up hits during the count-in: not part of the take.
    for (const at of [500, 1000]) clock.in(at, () => session.fake!.hit(2));
    await clock.pass(6300);
    // Only the click sounded: four beats of count-in on A4, none of the pattern.
    expect(host).toEqual([3, 3, 3, 3]);
    // A window longer than the take is cut to the click.
    const c = await call("compare_playing", { notes, bars: 1, seconds: 10 });
    expect(c.data.hitsOutsideTheClick).toBe(2);
    expect(c.data.tempoSource).toBe("playback");
    expect(c.data.score.percent).toBe(100);
    expect(c.data.timing.against).toBe("the click");
    expect(c.data.timing.meanOffsetMs).toBe(20);
    expect(c.data.offBySteps).toBeUndefined();
    const a = await call("analyze_playing", { seconds: 6 });
    expect(a.data.tempo).toEqual({ bpm: 120, source: "playback" });
    expect(a.data.timing.against).toBe("the click");
    expect(a.data.timing.meanOffsetMs).toBe(20);
    // A take played long after the click isn't timed against it.
    await clock.pass(1500);
    for (let i = 0; i < 8; i++) clock.in(i * 125, () => session.fake!.hit(i % 2));
    await clock.pass(1100);
    const later = await call("analyze_playing", { seconds: 2, bpm: 120 });
    expect(later.data.timing.against).toBe("your own average");
    expect(later.data.timing.meanOffsetMs).toBeUndefined();
    expect(later.data.timing.note).toContain("can't tell if the whole take was early or late");
  }));

  test("a listen that starts partway into a click take still hears all of it", () => onClock(async (clock) => {
    const { session, call } = await connect();
    const notes = [{ step: 0, pad: "A1" }, { step: 4, pad: "A2" }, { step: 8, pad: "A1" }, { step: 12, pad: "A2" }];
    await call("play_pattern", { notes, bars: 1, bpm: 120, loops: 2, clickPad: "A4", muted: true });
    const started = clock.now();
    for (const loop of [0, 1]) for (const n of notes) clock.in(2000 + (loop * 16 + n.step) * 125, () => session.fake!.hit(n.pad === "A1" ? 0 : 1));
    // The agent takes 3 s to ask, 1 s into the take, and asks for only 2 s.
    await clock.pass(3000);
    const c = await clock.until(call("compare_playing", { notes, bars: 1, listenSeconds: 2 }));
    // Half a beat after the click ends, for a late last hit.
    expect(clock.now() - started).toBe(6250);
    expect(c.data.score).toMatchObject({ expected: 8, hit: 8, missed: 0 });
    expect(c.data.timing.against).toBe("the click");
  }));

  test("two plays at once leave one playback, and stop stops it", async () => {
    const { call } = await connect();
    const notes = [{ step: 0, pad: "A1" }];
    await Promise.all([call("play_pattern", { notes, bars: 1, loops: 8 }), call("play_pattern", { notes, bars: 1, loops: 8 })]);
    expect((await call("stop_playback")).data).toEqual({ stopped: true });
    expect((await call("status")).data.playback).toBeNull();
  });

  test("long listens report progress", () => onClock(async (clock) => {
    const { client } = await connect();
    const seen: Array<{ progress: number; total?: number; message?: string }> = [];
    const t0 = clock.now();
    await clock.until(client.callTool({ name: "events", arguments: { listenMs: 2500 } }, { onprogress: (p) => seen.push(p) }));
    expect(clock.now() - t0).toBe(2500);
    expect(seen.map((p) => p.progress)).toEqual([1, 2]);
    expect(seen[0]).toMatchObject({ total: 3, message: "listening: 2 s left" });
    expect(seen[1]).toMatchObject({ message: "listening: 1 s left" });
  }));

  test("cancelling a change doesn't leave it half done: it lands, and undo takes it back", async () => {
    const { client, call, session } = await connect();
    const stop = new AbortController(), writes = session.fake!.writesSeen;
    // Cancel at the worst moment: the unit has just started to write the sample.
    writes.push = (...w) => { stop.abort(); return Array.prototype.push.apply(writes, w); };
    const load = { pad: "B1", synth: { seconds: 1, layers: [{ wave: "sine", freq: 80 }] }, name: "LONG" };
    await expect(client.callTool({ name: "load_sample", arguments: load }, { signal: stop.signal })).rejects.toThrow();
    // The next call waits its turn, so it sees the unit after the change.
    expect((await call("read_pad", { pad: "B1" })).data).toMatchObject({ empty: false, name: "LONG", lengthFrames: 48000 });
    expect((await call("changes")).data.undo[0].label).toContain("pad B1");
    await call("undo");
    expect((await call("read_pad", { pad: "B1" })).data.empty).toBe(true);
  });

  test("load a kit from a folder or a list as one change, undone in one step", async () => {
    const { call, home } = await connect();
    const kit = join(home, "kit");
    mkdirSync(kit);
    for (const [i, f] of ["2 snare.wav", "10 hat.wav", "1 kick.wav", "notes.txt"].entries()) {
      writeFileSync(join(kit, f), f.endsWith(".wav") ? encodeWav({ rate: 48000, channels: 1, samples: new Int16Array(4800).map((_, j) => Math.round(9000 * Math.sin(j / (3 + i)))) }) : "not audio");
    }
    const before = (await call("status")).data.history.undoDepth;
    const r = await call("load_kit", { folder: kit, startPad: "C1", settings: { level: 90 } });
    expect(r.isError).toBe(false);
    expect(r.data.loaded).toEqual(["C1 1 kick (0.1 s)", "C2 2 snare (0.1 s)", "C3 10 hat (0.1 s)"]);
    expect((await call("read_pad", { pad: "C2" })).data).toMatchObject({ name: "2 snare", level: 90 });
    expect((await call("status")).data.history.undoDepth).toBe(before + 1);
    const list = await call("load_kit", { pads: [{ pad: "D1", synth: { seconds: 0.2, layers: [{ wave: "sine", freq: 150, freqEnd: 45, decayMs: 120 }] }, name: "808" }, { pad: "D2", file: join(kit, "1 kick.wav") }] });
    expect(list.data.loaded.map((p: string) => p.split(" ")[0])).toEqual(["D1", "D2"]);
    await call("undo");
    expect((await call("read_pad", { pad: "D1" })).data.empty).toBe(true);
    expect((await call("read_pad", { pad: "C1" })).data.empty).toBe(false);
    await call("undo");
    for (const pad of ["C1", "C2", "C3"]) expect((await call("read_pad", { pad })).data.empty).toBe(true);
    expect((await call("load_kit", { folder: join(home, "nope") })).text).toContain("no such folder");
    expect((await call("load_kit", { folder: kit, startPad: "J15" })).text).toContain("past J16");
    expect((await call("load_kit", { pads: [{ pad: "E1", file: join(kit, "1 kick.wav") }, { pad: "e1", file: "/nonexistent.wav" }] })).text).toBe("pad E1 is listed twice");
    // Kit-wide settings can't hold per-file things like a name or points in frames.
    const strict = await call("load_kit", { folder: kit, settings: { start: 100 } });
    expect(strict.isError).toBe(true);
    expect(strict.text).toContain("start");
  });

  test("a synth or settings that can't be are refused before anything is written, and the answer says what's wrong", async () => {
    const { call, session } = await connect(), good = { seconds: 0.2, layers: [{ wave: "sine" }] };
    const wrong: Array<[says: string, one: Record<string, unknown>]> = [
      ["wave", { synth: { seconds: 0.2, layers: [{ wave: "wobble" }] } }],
      ["freq", { synth: { seconds: 0.2, layers: [{ wave: "sine", freq: -5 }] } }],
      ["layers", { synth: { seconds: 0.2, layers: [] } }],
      ["seconds", { synth: { layers: good.layers } }],
      ["level", { synth: good, settings: { level: 999 } }],
      ["playMode", { synth: good, settings: { playMode: "sideways" } }],
    ];
    for (const [says, { synth, settings }] of wrong) {
      for (const r of [await call("load_sample", { pad: "B1", synth, settings }), await call("load_kit", { pads: [{ pad: "B1", synth: good }, { pad: "B2", synth }], settings })]) {
        expect({ says, refused: r.isError }).toEqual({ says, refused: true });
        expect(r.text).toContain(says);
      }
    }
    expect(session.fake!.writesSeen).toEqual([]);
    expect((await call("changes")).data.undoDepth).toBe(0);
  });

  test("an agent on DOOM OS is told where the answers about it are, and one on stock isn't", async () => {
    const doom = await connect({ firmware: "doomos" }), uri = (await doom.call("status")).data.doomOsGuide;
    expect(((await doom.client.readResource({ uri })).contents[0] as { text: string }).text).toContain("load_instrument");
    expect((await (await connect()).call("status")).data.doomOsGuide).toBeUndefined();
  });

  test("events listenMs collects everything heard in that time", async () => {
    const { session, call } = await connect();
    session.fake!.startPlayer(120);
    const r = await call("events", { listenMs: 1200, types: ["pad"] });
    session.fake!.stopPlayer();
    // 120 BPM: a hat every 8th (250 ms) plus kicks and snares, so well over one event.
    expect(Number(/events: (\d+)/.exec(r.text)![1])).toBeGreaterThanOrEqual(5);
  });

  test("starter prompts put the focus on its own last line (OpenCode passes \"$1\")", async () => {
    const { client } = await connect();
    const text = async (name: string, args?: Record<string, string>) => ((await client.getPrompt({ name, arguments: args })).messages[0]!.content as { text: string }).text;
    expect(await text("practice")).not.toContain("Focus");
    expect(await text("practice")).toContain("compare_playing");
    expect(await text("teach", { focus: "$1" })).toMatch(/\n\nFocus: \$1$/);
    expect(await text("teach", { focus: "ghost notes" })).toMatch(/^Teach me a technique[\s\S]*Focus: ghost notes$/);
  });

  test("send_midi takes one flat message shape and says what's missing", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const n = fake.midiReceived.length;
    const r = await call("send_midi", { messages: [{ type: "cc", channel: 2, controller: 19, value: 127 }, { type: "program_change", channel: 1, program: 3 }, { type: "start" }] });
    expect(r.data).toEqual({ sent: 3 });
    expect(fake.midiReceived.slice(n).map((b) => [...b])).toEqual([[0xb1, 19, 127], [0xc0, 3], [0xfa]]);
    const bad = await call("send_midi", { messages: [{ type: "note_on", channel: 1, note: 36 }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("note_on needs velocity");
  });

  test("tool schemas avoid constructs some model providers reject", async () => {
    const { client } = await connect();
    const s = JSON.stringify((await client.listTools()).tools.map((t) => t.inputSchema));
    for (const bad of ["oneOf", "anyOf", "allOf", "propertyNames", "patternProperties", "$ref", '"const"']) expect(s).not.toContain(bad);
  });

  test("any file: write, read back and delete, all undoable", async () => {
    const { call, session } = await connect();
    const fake = session.fake!;
    const pic = "ROLAND/SP-404MKII/PROJECT_01/PICTURE/screen_saver_1.bmp";
    expect((await call("write_file", { path: pic, base64: Buffer.from("BMfake").toString("base64") })).isError).toBe(false);
    expect(new TextDecoder().decode(fake.files.get(`dev:${pic}`)!)).toBe("BMfake");
    expect((await call("read_file", { path: pic })).text).toContain("BMfake");
    await call("delete_file", { path: "ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_00.CHN" });
    expect(fake.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_00.CHN")).toBe(false);
    await call("write_chain", { chain: 2, patterns: ["A1", "A2", "A2"] });
    expect(new TextDecoder().decode(fake.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_01.CHN")!)).toContain('<PTN NUMBER="1"/>');
    await call("undo", { steps: 3 });
    expect(fake.files.has(`dev:${pic}`)).toBe(false);
    expect(fake.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_00.CHN")).toBe(true);
    expect(fake.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_01.CHN")).toBe(false);
    expect((await call("delete_pattern", { slot: "J16" })).isError).toBe(true);
  });

  test("a change that changes nothing isn't one to undo: undo still takes back the last real change", async () => {
    const { call } = await connect();
    expect((await call("set_pad", { pad: "A1", settings: { level: 50 } })).data.change).toContain("#1");
    // The unit already has all of these.
    for (const [tool, args] of [
      ["set_pad", { pad: "A1", settings: { level: 50 } }],
      ["set_project", {}],
      ["pad_action", { pad: "B5", action: "delete" }],
      ["move_pad", { from: "A1", to: "A1" }],
    ] as const) {
      const r = await call(tool, args);
      expect(r.isError).toBe(false);
      expect(r.data.change).toContain("nothing to undo");
    }
    expect((await call("changes")).data).toMatchObject({ undoDepth: 1, undo: [{ id: 1 }] });
    expect((await call("undo")).data.undone).toMatchObject([{ id: 1 }]);
    expect((await call("read_pad", { pad: "A1" })).data.level).toBe(127);
    // Nor does it take away what can be redone.
    await call("set_pad", { pad: "A1", settings: { level: 127 } });
    expect((await call("redo")).data.redone).toMatchObject([{ id: 1 }]);
    expect((await call("read_pad", { pad: "A1" })).data.level).toBe(50);
  });

  test("a pad's start has to come before its end, whichever is moved", async () => {
    const { call } = await connect();
    const { end } = (await call("read_pad", { pad: "A1" })).data;
    for (const settings of [{ start: 20, end: 10 }, { start: end }, { end: 0 }]) {
      const r = await call("set_pad", { pad: "A1", settings });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("has to come before end");
    }
    expect((await call("set_pad", { pad: "A1", settings: { start: 100, end: 2000 } })).data.settings).toMatchObject({ start: 100, end: 2000 });
    expect((await call("changes")).data.undoDepth).toBe(1);
  });

  test("names are written as the unit can show them, and files are found whatever is between their words", async () => {
    const { call, session } = await connect();
    // The unit's names are ASCII: an accent is dropped, not written as a byte it shows as something else.
    expect((await call("set_pad", { pad: "A1", settings: { name: "Café Señor" } })).isError).toBeFalsy();
    expect((await call("read_pad", { pad: "A1" })).text).toContain("Cafe Senor");
    for (const f of ["Kick (909) [dry].wav", "Kick+808.wav"]) session.fake!.putFile(`sd:IMPORT/odd/${f}`, new Uint8Array(4));
    expect((await call("find_files", { query: "kick 909 dry" })).data.found).toEqual(["SD:IMPORT/odd/Kick (909) [dry].wav"]);
    expect((await call("find_files", { query: "kick (808)" })).data.found).toEqual(["SD:IMPORT/odd/Kick+808.wav"]);
  });

  test("a file changed by hand is noticed whatever its name: git escapes names that aren't ASCII", async () => {
    const { call, session } = await connect();
    for (const name of ["loop.txt", "café señor.txt"]) {
      const path = `SD:IMPORT/${name}`;
      await call("write_file", { path, text: "one" });
      session.fake!.putFile(`sd:IMPORT/${name}`, new TextEncoder().encode("by hand"));
      expect((await call("write_file", { path, text: "two" })).data.changedOnUnitBefore).toEqual([`files/sd/IMPORT/${name}`]);
    }
    expect((await call("undo")).data.undone[0].warnings).toBeUndefined();
    expect(new TextDecoder().decode(session.fake!.files.get("sd:IMPORT/café señor.txt")!)).toBe("by hand");
  });

  test("a cursor from before the server restarted gets what has happened since, not silence", async () => {
    const { call, session } = await connect();
    session.fake!.hit(0);
    await until(() => session.events.since(0, { types: ["pad"] }).length > 0);
    const { cursor } = session.events;
    // Left over from a server that had seen far more.
    const stale = await call("events", { since: cursor + 5000, types: ["pad"] });
    expect(stale.text).toContain(`cursor: ${cursor}`);
    expect(stale.text).toMatch(/events: 1\n.*\n.*A1/);
    expect((await call("events", { since: cursor, types: ["pad"] })).text).toContain("events: 0");
  });

  test("snapshot and history go to the local git store", async () => {
    const { call } = await connect({ firmware: "doomos" });
    const s = (await call("snapshot")).data;
    expect(s.nonStockData).toEqual(["FAKE_DOOMOS_DATA.DAT"]);
    expect(s.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect((await call("history")).text).toContain("PROJECT_01: snapshot");
  });

  test("the cable comes out and goes back in: the agent is told, and carries on with its undo history", async () => {
    const { call, session } = await connect();
    await call("set_pad", { pad: "A1", settings: { level: 50 } });
    const unit = session.fake!;
    unit.unplug();
    const lost = await call("read_pad", { pad: "A1" });
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain("Unit unavailable");
    expect((await call("events", { since: 0, types: ["connection"] })).text).toContain('"state":"serial-lost"');
    unit.plug();
    await until(async () => (await call("status")).data.connection.serial !== null, () => "the 404 to be back");
    expect((await call("read_pad", { pad: "A1" })).data.level).toBe(50);
    await call("undo");
    expect((await call("read_pad", { pad: "A1" })).data.level).toBe(127);
  }, 15000);

  test("the cable comes out in the middle of a change: undo takes back that change, not the one before", async () => {
    const { call, session } = await connect();
    const path = "SD:IMPORT/notes.txt", unit = session.fake!, writes = unit.writesSeen;
    await call("write_file", { path, text: "first" });
    // The unit has just emptied the file to write it again.
    writes.push = (...w) => { unit.unplug(); return Array.prototype.push.apply(writes, w); };
    expect((await call("write_file", { path, text: "second" })).isError).toBe(true);
    writes.push = Array.prototype.push;
    unit.plug();
    await until(async () => (await call("status")).data.connection.serial !== null, () => "the 404 to be back");
    expect((await call("read_file", { path })).text).not.toContain("first");
    await call("undo");
    expect((await call("read_file", { path })).text).toContain("first");
  }, 15000);

  test("an agent that calls while the 404 is being let go of gets it back", async () => {
    const { call, session } = await connect();
    const closing = run(session.close()), opening = run(session.start());
    expect((await call("status")).data.unit).toMatchObject({ project: 1, selectedPad: "A1" });
    await Promise.all([closing, opening]);
    expect((await call("read_pad", { pad: "A1" })).data.name).toBe("KICK DUSTY");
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

describe("what can't get out of the sampler", () => {
  test("git files from the unit never reach the history repo", async () => {
    const { call, home } = await connect();
    for (const path of ["SD:x/.git/config", "SD:x/.GIT/HEAD", "SD:.gitattributes", "SD:x/git~1/config"]) expect((await call("write_file", { path, text: "x" })).isError).toBe(true);
    expect((await call("write_file", { path: "SD:x/ok.txt", text: "x" })).isError).toBe(false);
    expect(existsSync(join(home, "history", "files", "sd", "x", ".git"))).toBe(false);
  });

  test("playlists and endless filters don't get past ffmpeg", async () => {
    const { ffmpegToWav } = await import("../src/audio/pcm");
    const list = join(tmp, "list.wav");
    writeFileSync(list, "ffconcat version 1.0\nfile other.wav\n");
    await expect(run(ffmpegToWav(list))).rejects.toThrow("ffmpeg failed");
    const wav = join(tmp, "one.wav");
    writeFileSync(wav, encodeWav({ rate: 48000, channels: 1, samples: new Int16Array(4800) }));
    expect((await run(ffmpegToWav(wav))).length).toBeGreaterThan(9000);
    await expect(run(ffmpegToWav(wav, ["-af", "aloop=-1:1000,atrim=start=1000000000"], 500))).rejects.toThrow("too long");
  });
});
