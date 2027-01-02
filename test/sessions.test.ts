/** Session recordings: after something went wrong, do they say what happened? Through the server, it's tested in follow.test.ts. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeSp404 } from "../src/device/fake";
import { Recorder, recordings, type Entry } from "../src/sessions/recorder";
import { readRecording, story } from "../src/sessions/show";
import { closeAll, connect, tmp } from "./agent";
import { onClock } from "./clock";

afterAll(closeAll);

function recording(dir = join(mkdtempSync(join(tmp, "s-")), "sessions")) {
  const o = { on: true, log: [] as string[] };
  const recorder = new Recorder({ dir: () => dir, on: () => o.on, log: (m) => o.log.push(m), about: { version: "test", via: "mcp", system: "test", simulated: true, firmware: "stock" } });
  /** All there is, by session. */
  const sessions = () => { recorder.flush(); return recordings(dir).map((r) => readRecording(r.file)); };
  return { dir, recorder, o, sessions, last: () => sessions().at(-1) ?? [] };
}
const of = <T extends Entry["type"]>(entries: Entry[], type: T) => entries.filter((e): e is Extract<Entry, { type: T }> => e.type === type);

test("a pattern in one bank with its sounds on another: the answer names both, and the recording proves which file it went to", async () => {
  const r = recording(), a = await connect({ recorder: r.recorder });
  // From a real session: the kit went on pads C1-C14, the patterns in B1-B8, and the person was told "on bank C".
  const wrote = await a.call("write_pattern", { slot: "B3", grid: "C1 |x... x... x... x...|\nC2 |.... x... .... x...|" });
  expect(wrote.data.banks).toContain("pattern bank B");
  expect(wrote.data.banks).toContain("pad bank C");
  // Nothing to mix up when they're the same.
  expect((await a.call("write_pattern", { slot: "C3", grid: "C1 |x... x... x... x...|" })).data.banks).toBeUndefined();

  const entries = r.last(), [first, second] = of(entries, "call");
  expect(first).toMatchObject({ from: "test", tool: "write_pattern", args: { slot: "B3" } });
  const opened = (call: string) => of(entries, "sent").filter((e) => e.call === call && e.what.endsWith("to write")).map((e) => e.what);
  expect(opened(first!.call)).toEqual(["open ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00019.BIN (pattern B3) to write"]);
  expect(opened(second!.call)).toEqual(["open ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00035.BIN (pattern C3) to write"]);
  // The bytes on the cable are the pattern that's on the unit now.
  const sent = of(entries, "sent").find((e) => e.call === first!.call && e.what.startsWith("write "))!;
  const now = await a.call("read_file", { path: "ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00019.BIN" });
  expect(now.isError).toBe(false);
  const onUnit = Buffer.from((a.session.fake as unknown as { files: Map<string, Uint8Array> }).files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00019.BIN")!).toString("hex");
  expect(sent.hex).toContain(onUnit);
  // What the agent was told is what it says.
  expect(of(entries, "answer")[0]!.text.join("\n")).toBe(wrote.text);
});

test("calls at the same time keep their own messages, and what the program does by itself is left out", () => onClock(async (clock) => {
  const r = recording(), a = await connect({ recorder: r.recorder });
  await clock.until(Promise.all([a.call("set_pad", { pad: "A1", settings: { level: 11 } }), a.call("set_pad", { pad: "A2", settings: { level: 22 } }), a.call("read_pad", { pad: "A3" })]));
  let entries = r.last();
  for (const [pad, level] of [["A1", 11], ["A2", 22]] as const) {
    const { call } = of(entries, "call").find((c) => (c.args as { pad: string }).pad === pad)!;
    const sets = of(entries, "sent").filter((e) => e.call === call && e.what.startsWith("set "));
    expect(sets.length).toBeGreaterThan(0);
    for (const s of sets) expect(s.what).toContain(`pad ${pad} to ${level}`);
    expect(of(entries, "got").filter((e) => e.call === call && e.what.startsWith("settings of pad")).every((e) => e.what === `settings of pad ${pad}`)).toBe(true);
  }
  // Plugged in again, it's this call that opens the unit. The watching that starts with it isn't the call's.
  const unit = a.session.fake!;
  await clock.pass(2100);
  unit.unplug();
  await clock.pass(1);
  unit.plug();
  await clock.until(a.call("status"));
  entries = r.last();
  // Ten minutes of watching the unit (thousands of messages), in which someone changes a pad by hand.
  const before = entries.length;
  await clock.pass(5 * 60_000);
  a.session.fake!.loadByHand(2, "MY KICK");
  await clock.pass(5 * 60_000);
  const since = r.last().slice(before);
  expect(since.filter((e) => e.type === "sent" || e.type === "got")).toEqual([]);
  expect(JSON.stringify(of(since, "event"))).toContain("MY KICK");
}));

test("a melody's recording says the unit rendered it, and which answers belong to that", () => onClock(async (clock) => {
  const r = recording(), a = await connect({ recorder: r.recorder });
  await clock.until(a.call("write_pattern", { slot: "A9", grid: "B1 @+3 |x... .... .... ....|" }));
  await clock.until(a.call("play_pattern", { slot: "A9", loops: 1 }));
  const entries = r.last(), { call } = of(entries, "call")[1]!;
  const said = entries.flatMap((e) => ((e.type === "sent" || e.type === "got") && e.call === call ? [e.what] : []));
  const at = ["get ready to render", "render pattern A9", "go to byte 0", "rendered pattern A9", "stop rendering"].map((w) => said.indexOf(w));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((x, y) => x - y));
  expect(said).not.toContain("?");
}));

test("notes of a pattern that plays on after the answer belong to the call that started it", () => onClock(async (clock) => {
  const r = recording(), a = await connect({ recorder: r.recorder });
  await clock.until(a.call("play_pattern", { grid: "C5 |x... x... x... x...|", bpm: 120, loops: 1 }));
  await clock.until(a.call("status"));
  await clock.pass(5000);
  const entries = r.last(), { call } = of(entries, "call")[0]!;
  const notes = of(entries, "sent").filter((e) => e.port === "midi");
  expect(notes.filter((e) => e.what === "hit pad C5 at 110").length).toBe(4);
  expect(new Set(notes.map((e) => e.call))).toEqual(new Set([call]));
}));

test("the cable comes out during a write: the recording has what was sent until then and how it ended", async () => {
  const unit = new FakeSp404(), r = recording(), a = await connect({ recorder: r.recorder, unit });
  const { transport, sent } = { transport: a.session.client as unknown as { transport: { write(b: Uint8Array): void } }, sent: { n: 0 } };
  const write = transport.transport.write;
  transport.transport.write = (b) => { if (new TextDecoder().decode(b).includes("PTN00017.BIN") && ++sent.n === 3) unit.unplug(); write(b); };
  expect((await a.call("write_pattern", { slot: "B1", grid: "A1 |x... x... x... x...|" })).isError).toBe(true);
  const entries = r.last();
  expect(of(entries, "change")[0]!.label).toBe("write pattern B1 in project 1");
  expect(of(entries, "answer")[0]).toMatchObject({ isError: true });
  expect(JSON.stringify(of(entries, "event"))).toContain("serial-lost");
});

test("turned off, nothing more is written down, and turned on again it goes on, with no restart", () => onClock(async (clock) => {
  const r = recording();
  const call = (tool: string) => { const id = r.recorder.begin("a", tool, {}); if (id) r.recorder.end(id, { text: ["ok"] }); };
  const seen = () => r.sessions().map((s) => of(s, "call").map((c) => c.tool));
  call("one");
  await clock.pass(29 * 60_000);
  call("two");
  r.o.on = false;
  call("private");
  r.recorder.add({ type: "log", message: "private too" });
  expect(seen()).toEqual([["one", "two"]]);
  expect(JSON.stringify(r.sessions())).not.toContain("private");
  r.o.on = true;
  call("three");
  expect(seen().flat()).toContain("three");
}));

test("after half an hour, the next call starts a new recording and nothing is added to the old one", () => onClock(async (clock) => {
  const r = recording();
  const call = (tool: string) => r.recorder.end(r.recorder.begin("a", tool, {})!, { text: [] });
  call("evening");
  await clock.pass(31 * 60_000);
  r.recorder.add({ type: "log", message: "nobody's asking" });
  call("night");
  expect(r.sessions().map((s) => of(s, "call").map((c) => c.tool))).toEqual([["evening"], ["night"]]);
  expect(JSON.stringify(r.sessions())).not.toContain("nobody's asking");
}));

test("a full disk or a deleted folder never fails a call, and recording picks up again", async () => {
  const dir = join(mkdtempSync(join(tmp, "s-")), "sessions");
  // A file where the folder should be, so nothing can be written.
  writeFileSync(dir, "");
  const r = recording(dir), a = await connect({ recorder: r.recorder });
  expect((await a.call("status")).isError).toBe(false);
  expect((await a.call("status")).isError).toBe(false);
  expect(r.o.log.length).toBe(1);
  rmSync(dir);
  expect((await a.call("read_pad", { pad: "A1" })).isError).toBe(false);
  expect(of(r.last(), "call").map((c) => c.tool)).toEqual(["read_pad"]);
  rmSync(dir, { recursive: true });
  await a.call("status");
  await a.call("status");
  expect(existsSync(dir)).toBe(true);
  expect(of(r.last(), "call").at(-1)!.tool).toBe("status");
});

test("a call that reads thousands of things doesn't fill the disk, and what it changes is still all there", () => {
  const r = recording(), id = r.recorder.begin("a", "find_files", {})!;
  const message = (what: string) => () => ({ port: "serial" as const, what, bytes: 1, hex: "00" });
  for (let i = 0; i < 20_000; i++) { r.recorder.wire("sent", id, false, message("next in folder")); r.recorder.wire("got", id, false, message("a.wav")); }
  r.recorder.wire("sent", id, true, message("delete it"));
  r.recorder.wire("got", id, false, message("done"));
  r.recorder.end(id, { text: ["ok"] });
  const entries = r.last();
  expect(entries.length).toBeLessThan(2100);
  expect(entries.slice(-3).map((e) => (e as { what?: string }).what)).toEqual(["delete it", "done", undefined]);
  expect(of(entries, "answer")[0]!.leftOut).toBe(38_000);
});

test("a recording cut off by a crash still reads, and says which call never got an answer", () => {
  const r = recording();
  r.recorder.begin("a", "load_kit", { startPad: "C1" });
  const file = recordings(r.dir)[0]!.file;
  writeFileSync(file, `${readFileSync(file, "utf8")}{"at":"2026-12-31T1`);
  expect(story(readRecording(file))).toContain('asked    {"startPad":"C1"}\n  answer   none');
});
