import { describe, expect, test } from "bun:test";
import { noteToPad, padToNote } from "../src/midi/map";
import { MidiParser } from "../src/midi/parse";

describe("pad mapping", () => {
  test("mode A per the MIDI chart", () => {
    expect(padToNote(0)).toEqual([1, 48]); // A1
    expect(padToNote(12)).toEqual([1, 36]); // A13
    expect(padToNote(15)).toEqual([1, 39]); // A16
    expect(padToNote(3)).toEqual([1, 51]); // A4
    expect(padToNote(16 * 9 + 4)).toEqual([10, 44]); // J5
    expect(noteToPad(1, 35)).toEqual({ kind: "ext-source" });
    expect(noteToPad(16, 50)).toEqual({ kind: "chromatic", semitone: 2 });
    for (let pad = 0; pad < 160; pad++) {
      const [ch, n] = padToNote(pad);
      expect(noteToPad(ch, n)).toEqual({ kind: "pad", pad });
    }
  });
  test("mode B per the chart's examples", () => {
    const B = { mode: "B" as const };
    expect(padToNote(0, B)).toEqual([1, 24]); // A1
    expect(padToNote(12, B)).toEqual([1, 12]); // A13
    expect(padToNote(16, B)).toEqual([1, 40]); // B1
    expect(padToNote(80, B)).toEqual([2, 24]); // F1 on the second channel
    for (let pad = 0; pad < 160; pad++) {
      const [ch, n] = padToNote(pad, B);
      expect(noteToPad(ch, n, B)).toEqual({ kind: "pad", pad });
    }
  });
});

describe("parser", () => {
  test("running status, note-on velocity 0, realtime inside messages", () => {
    const p = new MidiParser();
    const ev = p.push(Uint8Array.from([0x90, 48, 100, 0xf8, 36, 90, 48, 0, 0xf0, 1, 2, 0xf7, 0xb3, 16, 64]));
    expect(ev.map((e) => e.type)).toEqual(["noteon", "clock", "noteon", "noteoff", "cc"]);
    expect(ev[2]).toEqual({ type: "noteon", channel: 1, note: 36, velocity: 90 });
    expect(ev[4]).toEqual({ type: "cc", channel: 4, controller: 16, value: 64 });
  });
  test("split across reads", () => {
    const p = new MidiParser();
    expect(p.push(Uint8Array.from([0x91]))).toEqual([]);
    expect(p.push(Uint8Array.from([40]))).toEqual([]);
    expect(p.push(Uint8Array.from([127]))).toEqual([{ type: "noteon", channel: 2, note: 40, velocity: 127 }]);
  });
});
