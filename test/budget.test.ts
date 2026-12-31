/**
 * How much an agent has to read. What a tool says stays in the conversation and is sent again with every later step, so
 * a long answer is paid for many times over, and so is every extra call. Each tool has a budget here, checked on a unit
 * that's as full and as busy as a real one gets. Over budget? Make the answer shorter: leave out what the agent already
 * has, and put detail behind an input. The budgets leave room for another field or two: they're there to catch a dump.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeWav } from "../src/audio/pcm";
import { FakeSp404 } from "../src/device/fake";
import { compose } from "../src/formats/compose";
import { padLabel } from "../src/formats/pads";
import { serializePattern } from "../src/formats/pattern";
import { MOST } from "../src/mcp/brief";
import { REMOTE_INSTRUCTIONS } from "../src/mcp/guide";
import { closeAll, connect } from "./agent";
import { onClock, type Clock } from "./clock";

afterAll(closeAll);

type Agent = Awaited<ReturnType<typeof connect>>;
const PROJECT = "ROLAND/SP-404MKII/PROJECT_01";
/** Four bars where 16 pads never play the same bar twice, with every velocity different. */
const DENSE = Array.from({ length: 16 }, (_, pad) => Array.from({ length: 64 }, (_, step) => ({ step, pad: padLabel(pad), velocity: 1 + ((step * 7 + pad * 13) % 127) })).filter((n) => (n.step * (pad + 3) + (n.step >> 4)) % 3 === 0)).flat();
const NOISE = { seconds: 0.1, layers: [{ wave: "noise" }] };

/** 160 named pads, 160 patterns, a full SD card folder, 30 changes, and a kit just loaded by hand. */
async function fullUnit(clock: Clock): Promise<Agent> {
  const a = await connect({ firmware: "doomos", unit: new FakeSp404({ doomos: true }) }), unit = a.session.fake!;
  for (let p = 0; p < 160; p++) unit.loadByHand(p, `${["KICK", "SNARE", "CLOSED HAT", "VOX CHOP"][p % 4]} ${p + 1}`);
  const dense = serializePattern(compose({ notes: DENSE, bars: 4 }).pattern);
  for (let p = 1; p <= 160; p++) unit.putFile(`dev:${PROJECT}/PTN/PTN${String(p).padStart(5, "0")}.BIN`, dense);
  for (let i = 0; i < 400; i++) unit.putFile(`sd:IMPORT/one shots/Roland TR-909 one shot ${i}.wav`, new Uint8Array(64));
  unit.putFile(`dev:${PROJECT}/NOTES.TXT`, new TextEncoder().encode("a line of text on the card\n".repeat(600)));
  // Machines find_sounds knows, among hundreds.
  for (const m of ["Linn-LM-1", "Linn-LM-2", "Oberheim-DMX", "Oberheim-DX", "Roland-TR808", "Roland-TR909", "Roland-TR707", "Sequential-Circuits-Drumtraks", "EMU-SP1200", "Akai-MPC60", ...Array.from({ length: 300 }, (_, i) => `Nobody-X${i}`)])
    for (const f of ["Kick", "Snare", "Rim", "Clap", "Closed Hat", "Open Hat", "Tom", "Crash"]) unit.putFile(`sd:IMPORT/drum_machines/${m}/${f}.wav`, new Uint8Array(64));
  // Four transients a second for 12 s: a long break.
  const loop = new Int16Array(12 * 48000).map((_, i) => Math.round(20000 * Math.sin(i / 9) * Math.exp(-(i % 12000) / 2000)));
  writeFileSync(join(a.home, "loop.wav"), encodeWav({ rate: 48000, channels: 1, samples: loop }));
  mkdirSync(join(a.home, "kit"));
  for (let i = 0; i < 16; i++) writeFileSync(join(a.home, "kit", `Roland TR-909 ${i}.wav`), encodeWav({ rate: 48000, channels: 1, samples: loop.slice(0, 4800) }));
  await clock.until(a.call("snapshot"));
  for (let i = 0; i < 30; i++) await clock.until(a.call("set_pad", { pad: padLabel(i), settings: { level: 90, pitchCoarse: 1 } }));
  await clock.pass(45_000);
  for (let p = 0; p < 64; p++) unit.loadByHand(p, `TR-909 SOUND ${p + 1}`);
  await clock.pass(5_000);
  return a;
}

const turn = (a: Agent, value: number) => { for (const l of (a.session.fake as unknown as { midiListeners: Set<(m: Uint8Array) => void> }).midiListeners) l(Uint8Array.of(0xb0, 16, value)); };
/** A minute of 16ths at 120 BPM, with a knob turned all the way through it. */
async function play(a: Agent, clock: Clock) {
  for (let i = 0; i < 480; i++) clock.in(i * 125, () => a.session.fake!.hit(i % 7, 60 + (i % 60)));
  for (let i = 0; i < 600; i++) clock.in(i * 100, () => turn(a, i % 128));
  await clock.pass(60_000);
}

const size = (text: string) => Buffer.byteLength(text);

/** The most bytes an answer may take, about 3 a token: for "done", for facts, for a grid or a page of a list, and for all of a full project. */
const DONE = 1000, FACTS = 3000, PAGE = 5500, PROJECT_MAX = 12_000;
/** Each tool, how it's asked, and its budget. In this order: some undo others. */
const budgets = (home: string): Array<[tool: string, args: Record<string, unknown>, most: number]> => [
  ["status", {}, FACTS],
  ["events", {}, PAGE], ["events", { since: 0 }, PAGE],
  ["analyze_playing", { seconds: 60 }, PAGE], ["capture_playing", { seconds: 32, bpm: 120 }, PAGE], ["compare_playing", { slot: "A5", seconds: 32, bpm: 120 }, PAGE],
  // 160 pads and 160 patterns.
  ["project", {}, PROJECT_MAX], ["project", { bank: "A" }, FACTS],
  ["read_pattern", { slot: "A5" }, FACTS],
  ["list_files", { path: "SD:IMPORT/one shots" }, PAGE], ["find_files", { query: "909" }, FACTS], ["read_file", { path: `${PROJECT}/NOTES.TXT` }, PAGE],
  ["play_pattern", { slot: "A5", loops: 1 }, DONE], ["stop_playback", {}, DONE], ["preview_pad", { pad: "A1" }, DONE], ["trigger_pads", { hits: [{ pad: "A1" }] }, DONE], ["send_midi", { messages: [{ type: "start" }] }, DONE],
  ["save_pattern", { notes: DENSE, bars: 4, name: "p" }, PAGE], ["write_pattern", { slot: "B1", notes: DENSE, bars: 4 }, PAGE], ["write_pattern", { slot: "B2", grid: "A1 |x... x... x... x...| x64" }, DONE],
  ["write_chain", { chain: 1, patterns: ["A1", "A2"] }, DONE], ["delete_pattern", { slot: "J16" }, DONE],
  ["make_sound", { name: "n", synth: NOISE }, DONE], ["load_sample", { pad: "A1", synth: NOISE }, DONE], ["load_kit", { folder: join(home, "kit"), startPad: "C1" }, DONE], ["export_sample", { pad: "A3" }, DONE],
  ["analyze_sample", { file: join(home, "loop.wav") }, DONE], ["chop_pad", { pad: "A3", slices: 8, mode: "equal" }, DONE],
  ["read_pad", { pad: "A2" }, DONE], ["set_pad", { pad: "A2", settings: { level: 80 } }, DONE], ["pad_action", { pad: "A2", action: "normalize" }, DONE], ["move_pad", { from: "A1", to: "A2" }, DONE],
  ["set_project", { tempo: 99 }, DONE], ["list_effects", {}, FACTS], ["list_effects", { target: "bus1" }, PAGE], ["set_effect", { target: "bus1", effect: 12, on: true, ctrl: { "1": 3 } }, DONE],
  ["write_file", { path: "SD:x.txt", text: "x" }, DONE], ["import_audio", { path: join(home, "loop.wav") }, DONE], ["delete_file", { path: "SD:x.txt" }, DONE],
  ["snapshot", {}, DONE], ["history", {}, FACTS], ["changes", {}, FACTS], ["changes", { id: 20 }, PAGE], ["undo", {}, DONE], ["redo", {}, DONE],
  ["list_instruments", {}, FACTS], ["list_instruments", { instrument: "FM" }, FACTS], ["find_sounds", { query: "80s new wave beats" }, PAGE], ["find_sounds", { query: "drums", limit: 12 }, PROJECT_MAX],
  ["load_instrument", { pad: "D1", instrument: "FM" }, DONE], ["set_instrument", { pad: "D1", settings: { decay: 300 } }, DONE], ["hear_unit", { hits: [{ pad: "D1" }] }, DONE],
  ["confirm_doom_os", { patternsWork: true }, DONE], ["select_project", { project: 1 }, DONE],
];

test("every tool's answer fits its budget on a full unit after a busy minute", () => onClock(async (clock) => {
  const a = await fullUnit(clock);
  await play(a, clock);
  const over: string[] = [], asked = new Set<string>();
  for (const [tool, args, most] of budgets(a.home)) {
    const r = await clock.until(a.call(tool, args));
    expect({ tool, said: r.isError ? r.text : "ok" }).toEqual({ tool, said: "ok" });
    if (size(r.text) > most) over.push(`${tool} ${JSON.stringify(args).slice(0, 60)}: ${size(r.text)} bytes, budget ${most}`);
    asked.add(tool);
  }
  expect(over).toEqual([]);
  // A new tool? Give it a budget above.
  expect((await a.client.listTools()).tools.map((t) => t.name).filter((t) => !asked.has(t))).toEqual([]);

  // Asked for everything, an answer still ends, and says how to get the rest.
  const all = await clock.until(a.call("read_pattern", { slot: "A5", notes: true }));
  await clock.until(a.call("write_pattern", { slot: "A6", startFrom: "A5", repeat: 16 }));
  const more = await clock.until(a.call("read_pattern", { slot: "A6", notes: true }));
  expect(size(all.text)).toBeLessThan(MOST + 300);
  expect(size(more.text)).toBeLessThan(MOST + 300);
  expect(more.text).toContain("Ask for less at a time");
  // Only there to stop a hang: it runs git hundreds of times, which takes a Windows runner 35 s on a good day.
}), 180_000);

test("what every conversation starts with fits its budget: tools, instructions, and each page of the guide", async () => {
  const { client } = await connect({ firmware: "doomos" });
  // One by one: agents often load only the tools they use, and there may be more tools one day.
  const big = (await client.listTools()).tools.filter((t) => size(JSON.stringify(t)) > 6000).map((t) => t.name);
  // With what the server adds for a 404 that's somewhere else.
  expect({ big, instructions: size(REMOTE_INSTRUCTIONS) < 3000 }).toEqual({ big: [], instructions: true });
  for (const { uri } of (await client.listResources()).resources) {
    const text = (await client.readResource({ uri })).contents.map((c) => (c as { text: string }).text).join("");
    expect({ uri, fits: size(text) < 6000 }).toEqual({ uri, fits: true });
  }
});

test("following someone who plays takes one call per phrase, not one per note, and misses nothing", () => onClock(async (clock) => {
  const a = await connect(), unit = a.session.fake!, start = clock.now();
  await clock.until(a.call("status"));
  // Four phrases of 24 notes, with 4 s between them. The agent takes 3 s to think after each answer.
  for (let phrase = 0; phrase < 4; phrase++) for (let i = 0; i < 24; i++) clock.in(1000 + phrase * 9300 + i * 222, () => unit.hit(i % 3));
  let since = a.session.events.cursor, calls = 0, heard = 0;
  while (clock.now() - start < 40_000) {
    const { text } = await clock.until(a.call("events", { since, waitMs: 45_000 }));
    calls++;
    heard += text.match(/\d\.\d\d A[123] 100/g)?.length ?? 0;
    since = Number(/cursor: (\d+)/.exec(text)![1]);
    await clock.pass(3000);
  }
  expect(heard).toBe(96);
  // One for each phrase, and one that hears nothing.
  expect(calls).toBeLessThanOrEqual(5);
}), 30_000);

test("a long poll isn't woken by what the agent did itself, and a knob's turn is one line", () => onClock(async (clock) => {
  const a = await connect();
  await clock.until(a.call("status"));
  const since = a.session.events.cursor, t0 = clock.now();
  await clock.until(a.call("play_pattern", { grid: "A1 |x... x... x... x...|", bpm: 120, loops: 1 }));
  for (let i = 0; i < 50; i++) clock.in(5000 + i * 20, () => turn(a, i));
  const { text } = await clock.until(a.call("events", { since, waitMs: 20_000, pauseMs: 1500 }));
  expect(clock.now() - t0).toBe(5000 + 49 * 20 + 1500);
  expect(text).toContain("cc 16 on channel 1: 0 to 49 (50 moves in 0.98 s)");
  expect(text).not.toContain("playback");
  expect((await a.call("events", { since, types: ["agent"] })).text).toContain("playback-ended");
}));

test("how much quiet ends a long poll is up to the agent: not at all to react at once, longer for sparse playing", () => onClock(async (clock) => {
  const a = await connect(), unit = a.session.fake!;
  await clock.until(a.call("status"));
  // One kick a bar at 96 BPM.
  const listen = async (pauseMs?: number) => {
    const t0 = clock.now(), since = a.session.events.cursor;
    for (let bar = 0; bar < 4; bar++) clock.in(1000 + bar * 2500, () => unit.hit(0));
    const { text } = await clock.until(a.call("events", { since, waitMs: 30_000, types: ["pad"], ...(pauseMs === undefined ? {} : { pauseMs }) }));
    const heard = { hits: Number(/events: (\d+)/.exec(text)![1]), after: clock.now() - t0 };
    await clock.pass(20_000);
    return heard;
  };
  expect(await listen(0)).toEqual({ hits: 1, after: 1000 });
  expect(await listen(3000)).toEqual({ hits: 4, after: 1000 + 3 * 2500 + 3000 });
}));
