/** Melodies: writing them, reading them back, and hearing them. */
import { afterAll, expect, test } from "bun:test";
import { heard, pitchOf } from "../src/analysis/hearing";
import { cardIn } from "../src/audio/record";
import { compose } from "../src/formats/compose";
import { renderGrid } from "../src/formats/grid";
import { noteHz } from "../src/formats/notes";
import { notes } from "../src/formats/pattern";
import { Effect } from "effect";
import { FakeSp404 } from "../src/device/fake";
import { loopLength, loopPieces, loopSample, sinkIn } from "../src/audio/play";
import { closeAll, connect } from "./agent";
import { onClock, type Clock } from "./clock";

afterAll(closeAll);

test("a melody is written in notes or semitones, reads back the same, and keeps its rests, holds and chords", async () => {
  const { call } = await connect({ firmware: "doomos" });
  await call("load_instrument", { pad: "B1", instrument: "synth bass", settings: { octave: 2 } });
  await call("load_instrument", { pad: "B2", instrument: "poly keys" });
  const grid = "A1 |x... x... x... x...|\nB1 @C2  |x-.. .... .... ....|\nB1 @Eb2 |.... x-.. .... ....|\nB1 @Bb1 |.... .... x--- ....|\nB2 @C3 |x--- ---- ---- ----|\nB2 @G3 |x--- ---- ---- ----|";
  const w = await call("write_pattern", { slot: "A9", grid });
  expect(w.isError).toBe(false);
  const read = await call("read_pattern", { slot: "A9", notes: true });
  expect(read.data.notes.filter((n: any) => n.pad === "B1")).toEqual([
    { step: 0, pad: "B1", velocity: 110, lengthSteps: 2, pitch: 0 }, { step: 4, pad: "B1", velocity: 110, lengthSteps: 2, pitch: 3 }, { step: 8, pad: "B1", velocity: 110, lengthSteps: 4, pitch: -2 }]);
  expect(read.text).toMatch(/B1 +@D#2 .*\|\.\.\.\. x-\.\. \.\.\.\. \.\.\.\.\|/);
  // The grid it draws can be written as it is.
  await call("write_pattern", { slot: "A10", grid: read.text.slice(read.text.indexOf("# 1 bar")) });
  const played = (r: typeof read) => r.data.notes.map((n: any) => `${n.pad} ${n.step} ${n.pitch} ${n.lengthSteps}`).sort();
  expect(played(await call("read_pattern", { slot: "A10", notes: true }))).toEqual(played(read));

  expect((await call("write_pattern", { slot: "A9", grid: "B1 @C4 |x... .... .... ....|" })).text).toContain("24 semitones above C2");
  expect((await call("write_pattern", { slot: "A9", grid: "A1 @C2 |x... .... .... ....|" })).text).toContain("semitones from the pad's own pitch");
});

/** A bassline in A9 on a 404: C2, D#2, A#1, C2, a beat each. */
const LINE = "B1 @C2  |x... .... .... x...|\nB1 @Eb2 |.... x... .... ....|\nB1 @Bb1 |.... .... x... ....|";
const TUNE = ["C2", "D#2", "A#1", "C2"];
async function withLine(clock: Clock, unit = new FakeSp404({ doomos: true })) {
  const agent = await connect({ firmware: "doomos", unit });
  const call = (name: string, args: Record<string, unknown> = {}) => clock.until(agent.call(name, args));
  await call("load_instrument", { pad: "B1", instrument: "synth bass", settings: { octave: 2 } });
  await call("set_project", { tempoHeard: 120 });
  await call("write_pattern", { slot: "A9", grid: LINE });
  /** The notes that come out of the unit, and the ms between them. */
  const listen = async (seconds: number) => {
    const { sounds = [] } = (await call("hear_unit", { seconds })).data;
    return { notes: sounds.map((s: any) => s.note), gaps: sounds.slice(1).map((s: any, i: number) => Math.round((s.atMs - sounds[i].atMs) / 20) * 20) };
  };
  return { ask: agent.call, client: agent.client, session: agent.session, unit, call, listen };
}

test("a melody played from chat comes out of the unit at its pitches, in time, as often as asked", () => onClock(async (clock) => {
  const { call, listen, unit } = await withLine(clock);
  const r = await call("play_pattern", { slot: "A9", loops: 2 });
  expect(r.data).toMatchObject({ bpm: 120, seconds: 4 });
  expect(await listen(5)).toEqual({ notes: [...TUNE, ...TUNE], gaps: Array(7).fill(500) });
  // Afterwards the unit's input is off again, and nothing plays on.
  expect(unit.extSource).toBe(false);
  expect((await call("status")).data.playback).toBeNull();
}));

test("a melody plays at another tempo, from another project, and leaves the unit as it was", () => onClock(async (clock) => {
  const { call, listen, unit } = await withLine(clock);
  const before = unit.fingerprint();
  expect((await call("play_pattern", { slot: "A9", loops: 1, bpm: 150 })).data).toMatchObject({ bpm: 150, seconds: 1.6 });
  expect(await listen(3)).toEqual({ notes: TUNE, gaps: Array(3).fill(400) });
  expect(unit.fingerprint()).toBe(before);
  await call("select_project", { project: 2 });
  await call("play_pattern", { slot: "A9", project: 1, loops: 1 });
  expect((await listen(3)).notes).toEqual(TUNE);
  expect((await call("status")).data).toMatchObject({ unit: { project: 2 }, changedByHand: [] });
}));

test("a melody can be stopped while the unit renders it and while it plays", () => onClock(async (clock) => {
  const { ask, call, listen, unit } = await withLine(clock);
  const asked = ask("play_pattern", { slot: "A9", loops: 4 });
  await clock.pass(500);
  expect((await call("stop_playback")).data.stopped).toBe(true);
  expect(await clock.until(asked)).toMatchObject({ isError: true, text: expect.stringContaining("stopped") });
  expect((await listen(3)).notes).toEqual([]);

  await call("play_pattern", { slot: "A9", loops: 8 });
  await clock.pass(700);
  expect((await call("stop_playback")).data.stopped).toBe(true);
  expect(unit.extSource).toBe(false);
  expect((await listen(3)).notes).toEqual([]);
}));

test("playing at another tempo is nothing to undo, and a cable that comes out while it's on is", () => onClock(async (clock) => {
  const { ask, call, unit } = await withLine(clock);
  const tempo = async () => (await call("project")).data.tempo;
  await call("set_project", { tempoHeard: 90 });
  await call("undo");
  const before = (await call("status")).data.history;
  expect(before.redoDepth).toBe(1);
  await call("play_pattern", { slot: "A9", loops: 1, bpm: 150 });
  expect((await call("status")).data.history).toEqual(before);
  await call("stop_playback");

  const asked = ask("play_pattern", { slot: "A9", loops: 1, bpm: 150 });
  await clock.pass(1000);
  unit.unplug();
  expect((await clock.until(asked)).isError).toBe(true);
  unit.plug();
  await clock.pass(5000);
  expect(await tempo()).toBe(150);
  await call("undo");
  expect(await tempo()).toBe(120);
}));

test("giving up on a melody stops the render, puts the tempo back and leaves the unit free", () => onClock(async (clock) => {
  const { call, client, listen, unit } = await withLine(clock);
  const before = unit.fingerprint(), start = clock.now(), giveUp = new AbortController();
  const asked = client.callTool({ name: "play_pattern", arguments: { slot: "A9", bpm: 60 } }, { signal: giveUp.signal }).catch(() => "given up");
  await clock.pass(700);
  giveUp.abort();
  expect(await clock.until(asked)).toBe("given up");
  // The next call gets its turn long before the 4 seconds of pattern would have been over.
  await call("read_pad", { pad: "B1" });
  await call("play_pattern", { slot: "A9", loops: 1 });
  expect(clock.now() - start).toBeLessThan(4000);
  expect((await listen(3)).notes).toEqual(TUNE);
  expect(unit.fingerprint()).toBe(before);
}));

test("404-agent ending during a render, as with Ctrl-C, stops it and puts the tempo back first", () => onClock(async (clock) => {
  const { ask, session, unit } = await withLine(clock);
  const before = unit.fingerprint(), start = clock.now();
  const asked = ask("play_pattern", { slot: "A9", bpm: 60 });
  await clock.pass(700);
  expect(unit.fingerprint()).not.toBe(before);
  await clock.until(Effect.runPromise(session.close()));
  expect(clock.now() - start).toBeLessThan(2000);
  expect(unit.fingerprint()).toBe(before);
  expect((await clock.until(asked)).isError).toBe(true);
}));

test("a loop is handed to the player in pieces that add up to all of it", () => {
  const sound = { rate: 48000, channels: 2, samples: Int16Array.from({ length: 40_002 }, (_, i) => i % 30_000) };
  const loop = { sound, times: 3, silenceMs: 250 }, all = [...loopPieces(loop)].flatMap((p) => [...p]);
  expect(all.length).toBe(24_000 + 3 * sound.samples.length);
  expect(all.length).toBe(loopLength(loop));
  expect(all.slice(0, 24_000).every((v) => v === 0)).toBe(true);
  expect(all.slice(24_000)).toEqual([...sound.samples, ...sound.samples, ...sound.samples]);
  expect(all.every((v, i) => v === loopSample(loop, i))).toBe(true);
});

test("a click counts a melody in on the beat, and the unit's input goes off again if notes toggle it", () => onClock(async (clock) => {
  const { call, listen, unit } = await withLine(clock, new FakeSp404({ doomos: true, extToggles: true }));
  await call("play_pattern", { slot: "A9", loops: 1, clickPad: "A1", countIn: 1 });
  // The clicks are A1, which has no instrument: 440 Hz here.
  const { notes, gaps } = await listen(5);
  expect(notes).toEqual([...Array(4).fill("A4"), ...TUNE]);
  for (const gap of gaps) expect(Math.abs(gap - 500)).toBeLessThanOrEqual(100);
  expect(unit.extSource).toBe(false);
}));

test("a melody that isn't on the unit isn't played on one note: the answer says how to hear it", async () => {
  const { call, session } = await connect({ firmware: "doomos" });
  const r = await call("play_pattern", { grid: "B1 @+3 |x... .... .... ....|", loops: 1 });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("write_pattern");
  expect(session.fake!.padsPlayedByHost).toEqual([]);
});

test("sound for the 404 goes to the 404, and its volume on the computer is made up for", () => {
  const listing = "Sink #1\n\tName: alsa_output.pci.analog-stereo\n\tMute: no\n\tVolume: front-left: 65536 / 100% / 0.00 dB\n\nSink #2\n\tName: alsa_output.usb-Roland_SP-404MKII_X-00.analog-surround-40\n\tMute: no\n\tVolume: front-left: 26214 /  40% / -23.88 dB,   front-right: 26214 /  40% / -23.88 dB\n";
  expect(sinkIn(listing)).toMatchObject({ name: "alsa_output.usb-Roland_SP-404MKII_X-00.analog-surround-40", muted: false });
  expect(sinkIn(listing)!.gain).toBeCloseTo(15.63, 1);
  expect(sinkIn(listing.replace(/Mute: no(?![\s\S]*Mute)/, "Mute: yes"))!.muted).toBe(true);
  expect(sinkIn(listing.split("\n\n")[0]!)).toBeNull();
});

test("notes on a pad share a voice in a line, as the unit records them, and ring together in a chord", () => {
  const bytes = (grid: string) => notes(compose({ grid }).pattern).map((n) => n.pitch);
  expect(bytes("A1 |x... x... .... ....|")).toEqual([0, 0]);
  expect(bytes("A1 @0 |x... .... .... ....|\nA1 @-5 |.... x... .... ....|")).toEqual([0x8d, 0x88]);
  expect(bytes("A1 @0 |x--- .... .... ....|\nA1 @+4 |x--- .... .... ....|")).toEqual([0x0d, 0x11]);
  const drawn = renderGrid(compose({ grid: "A1 @+12 |x--- .... .... ....|\nA1 @-12 |.... x-.. .... ....|" }).pattern, { 0: "@home" });
  expect(renderGrid(compose({ grid: drawn }).pattern, { 0: "@home" })).toBe(drawn);
});

test("a recording's notes are heard right, and noise isn't taken for one", () => {
  const rate = 48000, tone = (midi: number, seconds: number) => Float32Array.from({ length: seconds * rate }, (_, i) => { const t = (i / rate) * noteHz(midi); return 0.3 * Math.sin(2 * Math.PI * t) + 0.25 * Math.sin(4 * Math.PI * t) + 0.1 * Math.sin(6 * Math.PI * t); });
  for (const midi of [31, 36, 48, 60, 72]) expect(Math.abs(1200 * Math.log2(pitchOf(tone(midi, 0.4), rate)! / noteHz(midi)))).toBeLessThan(15);
  let seed = 1;
  const noise = Float32Array.from({ length: rate / 2 }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5);
  expect(pitchOf(noise, rate)).toBeNull();
  expect(heard({ rate, channels: 1, samples: new Int16Array(rate) })).toMatchObject({ silent: true, sounds: [] });
});

test("the 404 is found among the computer's sound cards", () => {
  expect(cardIn(" 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n                      HDA Intel PCH at 0x1 irq 1\n 2 [SP404MKII      ]: USB-Audio - SP-404MKII\n                      Roland SP-404MKII at usb-1\n")).toBe(2);
  expect(cardIn(" 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n")).toBeNull();
});

