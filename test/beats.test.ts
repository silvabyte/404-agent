/** Writing beats as grids, sounds from the card, and asking about DOOM OS once. */
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { encodeWav } from "../src/audio/pcm";
import { findFiles } from "../src/device/search";
import { compose } from "../src/formats/compose";
import { foldGrid, renderGrid } from "../src/formats/grid";
import { info, notes, parsePattern, serializePattern } from "../src/formats/pattern";
import { patternToSteps } from "../src/formats/steps";
import { closeAll, connect } from "./agent";
import { onClock } from "./clock";
import { run } from "./run";

afterAll(closeAll);

const steps = (grid: string, more = {}) => patternToSteps(compose({ grid, ...more }).pattern);
const wav = (seed: number) => encodeWav({ rate: 48000, channels: 1, samples: new Int16Array(4800).map((_, i) => Math.round(9000 * Math.sin(i / seed))) });

test("a four-bar beat in four lines: repeats, short rows that loop, accents and held notes", async () => {
  const { call } = await connect();
  const w = await call("write_pattern", { slot: "B1", grid: "A1 |x... x... x... x...| x4\nA2 |.... X... .... X..5|\nA3 |x.o.x.o.x.o.x.o. | x.o.x.o.x.o.x.xx|\nB1 |x--- ---- .... ....|" });
  expect(w.isError).toBe(false);
  expect(w.data).toMatchObject({ bars: 4, noteCount: 16 + 12 + 34 + 4 });
  expect(w.data.next).toContain("play_pattern");
  const back = (await call("read_pattern", { slot: "B1", notes: true })).data;
  const of = (pad: string) => back.notes.filter((n: any) => n.pad === pad);
  expect(of("A1").map((n: any) => n.step)).toEqual(Array.from({ length: 16 }, (_, i) => i * 4));
  expect(of("A2").slice(0, 3).map((n: any) => [n.step, n.velocity])).toEqual([[4, 127], [12, 127], [15, 70]]);
  expect(of("B1").map((n: any) => [n.step, n.lengthSteps])).toEqual([[0, 8], [16, 8], [32, 8], [48, 8]]);
});

test("what's drawn can be written: a printed grid gives the same grid back", () => {
  for (const grid of ["J16 |oooo xxxx .... x..x| x2", "# 2 bar(s) of 3/4\nC5 |x... x... x... | .... .... ..x.|"]) {
    const drawn = renderGrid(compose({ grid }).pattern, { 36: "A | NAME", 159: "LAST (2)" });
    expect(renderGrid(compose({ grid: drawn }).pattern, { 36: "A | NAME", 159: "LAST (2)" })).toBe(drawn);
  }
  // As the tools draw it: every velocity a letter stands for, held notes, and repeats folded up.
  const beat = "A1 |x... 4--- X..o 1..9| x4\nA2 |x... .... .... .... | .... x... .... ....| x2\nA3 |.... .... .... .... | .... .... .... .... | .... .... .... .... | .... .... .... x---|";
  const p = compose({ grid: beat }).pattern, folded = foldGrid(renderGrid(p, {}, { exact: true }));
  expect(folded).toContain("|x... 4--- X..o 1..9| x4\n");
  expect(folded).toContain("|x... .... .... .... | .... x... .... ....| x2\n");
  expect(patternToSteps(compose({ grid: folded }).pattern)).toEqual(patternToSteps(p));
  expect(info(compose({ grid: "# 1 bar(s) of 3/4\nC5 |x... x... x...|" }).pattern)).toMatchObject({ bars: 1, beatsPerBar: 3 });
});

test("a grid that isn't right says where, instead of writing something else", () => {
  const wrong: Array<[string, string]> = [
    ["A1 |x... x... x... x..|", "15 steps"],
    ["A1 |x... x... x... x...|x... x...|", "part 2 has 8 steps"],
    ["A1 |x... x... x... x..?|", '"?" isn\'t a step'],
    ["A1 |.--. x... x... x...|", "no note before it"],
    ["K1 |x... x... x... x...|", "can't read the grid line"],
    ["A17 |x... x... x... x...|", "bad pad number"],
    ["A1 x... x... x... x...", "can't read the grid line"],
    ["A1 |x... x... x... x...|\na1 |x... x... x... x...|", "two rows for A1"],
    ["A1 |x... x... x... x...| x2\nA2 |x... x... x... x...| x3", "whole number of times"],
    ["A1 |x... x... x... x...| x65", "x1 to x64"],
    ["", "no rows"],
  ];
  for (const [grid, says] of wrong) expect(() => compose({ grid })).toThrow(says);
  expect(() => compose({ grid: "A1 |x... x... x... x...| x32", repeat: 3 })).toThrow("at most 64");
  expect(() => compose({ notes: [] })).toThrow("bars is required");
});

test("a small edit leaves everything else in the pattern exactly as it was", () => {
  // As recorded on the unit: a snare 7 ticks early, its own velocities, a pitched note, and an effect knob's movement.
  const cc = [0, 0x8e, 1, 0, 0, 16, 99, 0], note = (delta: number, pad: number, vel: number, pitch = 0) => [delta, 0x2f + pad, 0, pitch, vel, 64, 120, 0];
  const fill = (n: number): number[][] => (n <= 0 ? [] : [[Math.min(n, 255), 0x80, 0, 0, 0, 0, 0, 0], ...fill(n - 255)]);
  const gap = (first: number[], ticks: number) => { first[0] = Math.min(ticks, 255); return [first, ...fill(ticks - 255)]; };
  const records = [note(0, 0, 101), ...gap(cc, 473), ...gap(note(0, 1, 93), 487), ...gap(note(0, 0, 55, 0x8f), 960)];
  const rec = parsePattern(Uint8Array.from([...records, [0, 0x8c, 0, 0, 0, 0, 0, 0], [1, 0, 0, 0, 0, 0x80, 1, 1]].flat()));
  const others = (p: typeof rec) => notes(p).filter((n) => n.pad < 2);
  const knob = (p: typeof rec) => p.records.filter((r) => r[1] === 0x8e).length;

  const hats = compose({ grid: "A3 |x.x. x.x. x.x. x.x.|", from: rec }).pattern;
  expect(others(hats)).toEqual(notes(rec));
  expect([notes(hats).length, knob(hats)]).toEqual([11, 1]);
  // It's still a file the unit can read.
  expect(notes(parsePattern(serializePattern(hats)))).toEqual(notes(hats));

  // Longer: what was there loops along.
  const four = compose({ from: hats, bars: 4 }).pattern;
  expect([info(four).bars, notes(four).length, knob(four)]).toEqual([4, 44, 4]);
  // A fill in the last bar only; the early snare in it goes, the ones before stay.
  const fillIn = compose({ grid: "A2 |.... x..x ..x. xxxx|", from: four, atBar: 4 }).pattern;
  const snares = notes(fillIn).filter((n) => n.pad === 1).map((n) => n.tick);
  expect(snares).toEqual([473, 1920 + 473, 3840 + 473, ...[4, 7, 10, 12, 13, 14, 15].map((s) => 5760 + s * 120)]);
  // A row of rests clears a pad, and only that one.
  expect(notes(compose({ grid: "A1 |.... .... .... ....|", from: four }).pattern).some((n) => n.pad === 0)).toBe(false);
  expect(() => compose({ grid: "A1 |x... x... x... x...| x2", from: four, atBar: 4 })).toThrow("run past");
  expect(steps("A1 |x... .... .... ....|", { repeat: 3 }).bars).toBe(3);
});

test("editing a slot from chat: startFrom, and undo puts the old one back", async () => {
  const { call } = await connect();
  const now = async () => (await call("read_pattern", { slot: "A1", notes: true })).data.notes, before = await now();
  const e = await call("write_pattern", { slot: "A1", startFrom: "A1", grid: "A6 |.... x... .... x...|" });
  expect(e.data.noteCount).toBe(14);
  expect((await now()).filter((n: any) => n.pad !== "A6")).toEqual(before);
  await call("undo");
  expect(await now()).toEqual(before);
  expect((await call("write_pattern", { slot: "A1", grid: "A1 |x|" })).isError).toBe(true);
  expect((await call("changes")).data.undoDepth).toBe(0);
});

test("find a kit on the SD card and load it, folder or single files, undone in one step", async () => {
  const { call, session } = await connect(), unit = session.fake!;
  for (let i = 0; i < 320; i++) unit.dirs.add(`sd:IMPORT/drum_machines/Machine ${i}`);
  for (const [i, f] of ["01 Kick.wav", "02 Snare.wav", "10 Hat.WAV", "._01 Kick.wav", "readme.txt"].entries()) unit.putFile(`sd:IMPORT/drum_machines/Roland_TR-909/${f}`, wav(3 + i));

  const page = (await call("list_files", { path: "SD:IMPORT/drum_machines" })).data;
  expect(page).toMatchObject({ total: 321, nextOffset: 100 });
  expect((await call("list_files", { path: "SD:IMPORT/drum_machines", offset: 300 })).data).toMatchObject({ folders: expect.arrayContaining(["Roland_TR-909"]), files: {} });

  const kit = (await call("find_files", { query: "tr 909" })).data;
  expect(kit.found).toEqual(["SD:IMPORT/drum_machines/Roland_TR-909/"]);
  const snare = (await call("find_files", { query: "909 snare" })).data.found[0];

  const loaded = await call("load_kit", { folder: kit.found[0], startPad: "C1", settings: { level: 90 } });
  expect(loaded.data.loaded).toEqual(["C1 01 Kick (0.1 s)", "C2 02 Snare (0.1 s)", "C3 10 Hat (0.1 s)"]);
  expect((await call("load_sample", { pad: "D1", file: snare, name: "SN" })).data.settings).toMatchObject({ name: "SN", lengthFrames: 4800 });
  await call("undo", { steps: 2 });
  for (const pad of ["C1", "C3", "D1"]) expect((await call("read_pad", { pad })).data.empty).toBe(true);
  expect((await call("load_kit", { folder: "SD:IMPORT/nope" })).text).toContain("no such folder");
  expect((await call("load_sample", { pad: "D1", file: "SD:IMPORT/nope.wav" })).text).toContain("no such file");
});

test("a big card: the likely folder is searched first, and it stops in time and says so", () => onClock(async (clock) => {
  // Every folder takes a second to list, as a full one does on the real link.
  const client = { listDir: (path: string) => Effect.promise(() => new Promise<void>((done) => { clock.in(1000, done); })).pipe(Effect.as(
    path === "SD:IMPORT" ? Array.from({ length: 300 }, (_, i) => ({ name: i === 250 ? "TR-909" : `Kit ${i}`, isDir: true })) : [{ name: "kick.wav", isDir: false }])) };
  const start = clock.now();
  const r = await clock.until(run(findFiles(client, "SD:IMPORT", "909 kick", { limit: 1, budgetMs: 40_000 })));
  expect(r.found).toEqual([{ path: "SD:IMPORT/TR-909/kick.wav", folder: false }]);
  expect(clock.now() - start).toBe(2000);
  const none = await clock.until(run(findFiles(client, "SD:IMPORT", "808 clap", { limit: 50, budgetMs: 40_000 })));
  expect(none.found).toEqual([]);
  expect([none.searched, none.left]).toEqual([40, 261]);
}));

test("DOOM OS: asked once, and never again once it's answered", async () => {
  const pattern = { slot: "A1", grid: "A1 |x... x... x... x...|" };
  const first = await connect({ firmware: "doomos" });
  expect((await first.call("write_pattern", pattern)).text).toContain("confirm_doom_os");
  expect((await first.call("write_pattern", pattern)).data.notes).toBeUndefined();
  await first.call("confirm_doom_os", { patternsWork: true });
  // Another day, on the same computer.
  const later = await connect({ firmware: "doomos", home: first.home });
  expect((await later.call("write_pattern", pattern)).data.notes).toBeUndefined();
  await later.call("confirm_doom_os", { patternsWork: false });
  expect((await later.call("write_pattern", pattern)).data.notes[0]).toContain("don't come out right");
  // On stock there's nothing to ask.
  expect((await (await connect()).call("write_pattern", pattern)).data.notes).toBeUndefined();
});
