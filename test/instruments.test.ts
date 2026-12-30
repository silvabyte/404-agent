/** DOOM OS instruments from chat: loading, changing, keeping and undoing them, on a simulated unit that links them as DOOM OS does. */
import { afterAll, expect, test } from "bun:test";
import { FakeSp404 } from "../src/device/fake";
import { bindingsPath, buildBindings, parseBindings } from "../src/formats/bindings";
import { describeValues, INSTRUMENTS, withValues } from "../src/doomos/instruments";
import { KITS, soundNamed, SOUNDS, storedSettings } from "../src/doomos/sounds";
import { closeAll, connect } from "./agent";
import { onClock, type Clock } from "./clock";

afterAll(closeAll);

const file = (project1: number) => `dev:${bindingsPath(project1)}`;
const records = (unit: FakeSp404, project1 = 1) => (unit.files.has(file(project1)) ? parseBindings(unit.files.get(file(project1))!).instruments : []);

/** An agent on a 404 with DOOM OS that takes a while to open a project, as the real one does. */
async function onDoom(clock: Clock, o: Parameters<typeof connect>[0] = {}) {
  const a = await connect({ firmware: "doomos", unit: new FakeSp404({ doomos: true, slowLoad: 3 }), ...o });
  const call = (name: string, args: Record<string, unknown> = {}) => clock.until(a.call(name, args));
  return { ...a, call, unit: a.session.fake! };
}

/** The instruments on a project's pads, as an agent reads them: {B1: "FM"}. */
const instruments = async (call: Awaited<ReturnType<typeof onDoom>>["call"]) => Object.fromEntries(Object.entries((await call("project")).data.pads as Record<string, string>)
  .flatMap(([pad, name]) => { const on = / \(([^()]+)\)$/.exec(name); return on ? [[pad, on[1]]] : []; }));

test("an instrument goes on a pad by name, in the open project or another, and undo and redo take it off and put it back", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  for (const project of [1, 2]) {
    const put = await call("load_instrument", { pad: "B1", instrument: "the FM synth", settings: { octave: 2, decay: 400 }, project });
    expect(put.data).toMatchObject({ pad: "B1", linked: true, instrument: { name: "FM", note: "C2", settings: { octave: 2 } } });
    expect(Math.abs(put.data.instrument.settings.decay - 400)).toBeLessThan(10);
    expect((await call("read_pad", { pad: "B1", project })).data.instrument).toEqual(put.data.instrument);
    expect((await call("project", { project })).data.pads.B1).toBe("FM KEYS (FM)");

    await call("undo");
    expect((await call("read_pad", { pad: "B1", project })).data).toMatchObject({ empty: true });
    expect(records(unit, project)).toEqual([]);
    await call("redo");
    expect((await call("read_pad", { pad: "B1", project })).data.instrument).toEqual(put.data.instrument);
  }
  // The person is where they were.
  expect((await call("status")).data.unit.project).toBe(1);
}));

test("all 20 instruments load by name, each with sounds of its own, mixed with samples in one change", () => onClock(async (clock) => {
  const { call } = await onDoom(clock);
  const pads = INSTRUMENTS.map((i, k) => ({ pad: `${"CD"[k >> 4]}${(k % 16) + 1}`, instrument: i.name }));
  const r = await call("load_kit", { pads: [...pads, { pad: "D16", synth: { seconds: 0.1, layers: [{ wave: "noise" }] } }] });
  expect(r.data.problem).toBeUndefined();
  expect(r.data.loaded).toHaveLength(21);
  expect(Object.values(await instruments(call))).toEqual(INSTRUMENTS.map((i) => i.name));
  expect((await call("undo")).data.undone).toHaveLength(1);
  expect(await instruments(call)).toEqual({});
}));

test("a kit loads by name, and a bank the person loaded in DOOM OS copies to another project with its instruments", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  expect((await call("load_kit", { kit: "New Wave kit", startPad: "B1" })).data).not.toHaveProperty("problem");
  expect(Object.keys(await instruments(call))).toHaveLength(16);
  await call("set_instrument", { pad: "B1", settings: { drive: 99 } });
  await call("set_pad", { pad: "B1", settings: { level: 77 } });
  const copy = await call("load_kit", { copyFrom: { project: 1, bank: "B" }, startPad: "C1", project: 3 });
  expect(copy.data.loaded).toHaveLength(16);
  const there = (await call("read_pad", { pad: "C1", project: 3 })).data;
  expect(there).toMatchObject({ level: 77, instrument: { name: "Kick", settings: { drive: 99 } } });
  expect(records(unit, 3).map((r) => r.settings)).toEqual(records(unit, 1).map((r) => r.settings));
}));

test("changing settings changes only those, and a wrong one says what there is", () => onClock(async (clock) => {
  const { call } = await onDoom(clock);
  const before = (await call("load_instrument", { pad: "A9", instrument: "wave synth", name: "MY WAVE" })).data.instrument.settings;
  const after = (await call("set_instrument", { pad: "A9", settings: { shape: "sync", tone: "1200" } })).data;
  expect(after.linked).toBe(true);
  expect(after.instrument.settings).toEqual({ ...before, shape: "sync", tone: after.instrument.settings.tone });
  expect(Math.abs(after.instrument.settings.tone - 1200)).toBeLessThan(30);
  expect((await call("read_pad", { pad: "A9" })).data.name).toBe("MY WAVE");
  const wrong = await call("set_instrument", { pad: "A9", settings: { cutoff: 900 } });
  expect(wrong.isError).toBe(true);
  expect(wrong.text).toContain('no setting "cutoff"');
  expect(wrong.text).toContain("tone (");
  expect((await call("set_instrument", { pad: "A9", settings: { shape: "banjo" } })).text).toContain("saw, square");
  expect((await call("set_instrument", { pad: "A1", settings: { decay: 100 } })).text).toContain("load_instrument");
  expect((await call("load_instrument", { pad: "A9", instrument: "theremin" })).text).toContain("no DOOM OS sound");
}));

test("instruments stay instruments when their pads are renamed, moved, swapped or trimmed, and go when a sample or nothing replaces them", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  const on = () => instruments(call);
  // Something else DOOM OS keeps in the file, which has to come through all of this untouched.
  const lock = new Uint8Array(84).fill(7);
  lock.set(new TextEncoder().encode("LOCK"), 4);
  unit.putFile(file(1), buildBindings({ instruments: [], others: [lock] }));

  await call("load_kit", { pads: [{ pad: "B1", instrument: "fm bell" }, { pad: "B2", instrument: "acid bass" }] });
  await call("set_pad", { pad: "B1", settings: { name: "DING" } });
  await call("move_pad", { from: "B1", to: "A1" });
  await call("move_pad", { from: "B2", to: "B9", mode: "overwrite" });
  await call("set_pad", { pad: "B9", settings: { end: 9600 } });
  await call("pad_action", { pad: "B9", action: "truncate" });
  // All of it still holds after the unit opens the project again.
  await call("select_project", { project: 2 });
  await call("select_project", { project: 1 });
  expect(await on()).toEqual({ A1: "FM", B9: "Poly" });

  await call("load_sample", { pad: "A1", synth: { seconds: 0.1, layers: [{ wave: "sine" }] } });
  await call("pad_action", { pad: "B9", action: "delete" });
  expect(await on()).toEqual({});
  await call("undo", { steps: 2 });
  expect(await on()).toEqual({ A1: "FM", B9: "Poly" });
  expect(parseBindings(unit.files.get(file(1))!).others).toEqual([lock]);
}));

test("without DOOM OS it says so, and a newer DOOM OS's file is left alone", () => onClock(async (clock) => {
  const stock = await onDoom(clock, { firmware: "stock", unit: undefined });
  expect((await stock.call("load_instrument", { pad: "B1", instrument: "fm" })).text).toContain("need DOOM OS");
  expect((await stock.call("changes")).data.undoDepth).toBe(0);

  const unsure = await onDoom(clock, { firmware: "auto", unit: new FakeSp404() });
  const r = (await unsure.call("load_instrument", { pad: "B1", instrument: "fm" })).data;
  expect(r).toMatchObject({ linked: false });
  expect(r.problem).toContain("Is DOOM OS on the 404?");

  const { call, unit } = await onDoom(clock);
  const newer = buildBindings({ instruments: [], others: [] });
  newer[4] = 2;
  unit.putFile(file(1), newer);
  const refused = await call("load_instrument", { pad: "B1", instrument: "fm" });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("needs an update");
  expect(unit.files.get(file(1))).toEqual(newer);
  // Samples still work.
  expect((await call("load_sample", { pad: "B1", synth: { seconds: 0.1, layers: [{ wave: "sine" }] }, name: "PLAIN" })).data.settings.name).toBe("PLAIN");
  expect((await call("read_pad", { pad: "B1" })).data).toMatchObject({ name: "PLAIN" });
  expect(unit.files.get(file(1))).toEqual(newer);
}));

test("a sample put on a pad of another project is still there, though that project takes a while to open", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  await clock.pass(40_000);
  await call("load_sample", { pad: "B3", project: 2, synth: { seconds: 0.2, layers: [{ wave: "sine" }] }, name: "KEPT" });
  expect((await call("read_pad", { pad: "B3", project: 2 })).data).toMatchObject({ name: "KEPT", seconds: 0.2 });
  // Nor does a half-open project look like one the person emptied.
  await call("select_project", { project: 2 });
  await call("select_project", { project: 1 });
  unit.openProject(1);
  await clock.pass(60_000);
  expect((await call("events", { since: 0, types: ["changed"] })).text).toContain("events: 0");
}));

test("the agent can hear a pad: that it sounds, when, and which note", () => onClock(async (clock) => {
  const { call } = await onDoom(clock);
  await call("load_instrument", { pad: "B1", instrument: "fm bass" });
  const r = (await call("hear_unit", { hits: [{ pad: "B1" }, { pad: "A1", atMs: 1000 }] })).data;
  expect(r.silent).toBe(false);
  expect(r.sounds.map((s: any) => s.note)).toEqual(["C2", "A4"]);
  expect(Math.abs(r.sounds[1].atMs - r.sounds[0].atMs - 1000)).toBeLessThan(15);
  expect((await call("hear_unit", { seconds: 1 })).data).toMatchObject({ silent: true, sounds: [] });
}));

test("every sound and kit is made of settings its instrument has, and settings read back as they were given", () => {
  for (const s of SOUNDS) {
    const stored = storedSettings(s);
    expect(withValues(s.type, stored, describeValues(s.type, stored))).toEqual(stored);
  }
  for (const i of INSTRUMENTS) expect(SOUNDS.some((s) => s.type === i.type)).toBe(true);
  for (const k of KITS) expect(k.sounds.filter((n) => !soundNamed(n))).toEqual([]);
});

test("a preview plays the pad it was asked for, though DOOM OS plays the one selected before", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  for (const [pad, index] of [["B2", 17], ["A1", 0]] as const) {
    await call("preview_pad", { pad, ms: 100 });
    expect(unit.played.at(-1)!.pad).toBe(index);
  }
}));

test("another project's settings are its own, and one that was never opened reads as the new one it is", () => onClock(async (clock) => {
  const { call } = await onDoom(clock);
  await call("set_project", { project: 2, name: "OTHER", tempo: 133 });
  expect((await call("project", { project: 2 })).data).toMatchObject({ project: 2, name: "OTHER", tempo: 133 });
  expect((await call("project", { project: 9 })).data).toMatchObject({ project: 9, name: "PROJECT_09", tempo: 90, pads: {}, patterns: {} });
}));

test("a whole kit goes into another project in a few switches, not a few for each pad", () => onClock(async (clock) => {
  const { call, unit } = await onDoom(clock);
  const switches = () => unit.controlSeen.filter((c) => c === 0x9a).length;
  const one = switches();
  await call("load_instrument", { project: 3, pad: "A1", instrument: "FM" });
  const many = switches();
  expect((await call("load_kit", { project: 4, kit: "new wave" })).data.loaded).toHaveLength(16);
  expect(switches() - many).toBe(many - one);
}));

test("pads that were deleted are gone, also for who looks from another project, and undo waits for the unit to delete them", () => onClock(async (clock) => {
  const { call } = await onDoom(clock, { unit: new FakeSp404({ doomos: true, slowLoad: 3, slowDelete: 3 }) });
  await call("select_project", { project: 4 });
  await call("load_kit", { pads: ["A1", "A2", "A3"].map((pad) => ({ pad, synth: { seconds: 0.1, layers: [{ wave: "sine" }] } })) });
  // Leaving saves the pads. The unit doesn't save it when they're deleted later.
  await call("select_project", { project: 1 });
  await call("select_project", { project: 4 });
  const undone = (await call("undo")).data.undone[0];
  expect(undone).not.toHaveProperty("warnings");
  expect((await call("project")).data.pads).toEqual({});
  await call("select_project", { project: 1 });
  expect((await call("project", { project: 4 })).data.pads).toEqual({});
}));

test("undo after the project was opened again has nothing to say about pads nobody touched", () => onClock(async (clock) => {
  const { call } = await onDoom(clock);
  await call("select_project", { project: 4 });
  await call("load_kit", { pads: ["A1", "A2"].map((pad) => ({ pad, synth: { seconds: 0.1, layers: [{ wave: "sine" }] } })) });
  await call("select_project", { project: 1 });
  await call("select_project", { project: 4 });
  await call("pad_action", { pad: "A1", action: "delete" });
  const undone = (await call("undo", { steps: 2 })).data.undone;
  expect(undone.map((u: any) => u.warnings)).toEqual([undefined, undefined]);
}));
