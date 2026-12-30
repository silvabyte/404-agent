/** Melodies: writing them, reading them back, and hearing them. */
import { afterAll, expect, test } from "bun:test";
import { heard, pitchOf } from "../src/analysis/hearing";
import { cardIn } from "../src/audio/record";
import { compose } from "../src/formats/compose";
import { renderGrid } from "../src/formats/grid";
import { noteHz } from "../src/formats/notes";
import { notes } from "../src/formats/pattern";
import { closeAll, connect } from "./agent";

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
  expect((await call("play_pattern", { grid: "B1 @+3 |x... .... .... ....|", loops: 1 })).data.pitches).toContain("own pitch");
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

