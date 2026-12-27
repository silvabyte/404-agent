import { describe, expect, test } from "bun:test";
import { buildPattern, info, notes, parsePattern, serializePattern } from "../src/formats/pattern";
import { renderGrid } from "../src/formats/grid";
import { buildPadconf, parsePadconf } from "../src/formats/padconf";
import { buildChain, parseChain } from "../src/formats/chain";
import { buildSmpHeader, parseSmpHeader } from "../src/formats/smp";
import { padLabel, parsePadLabel, patternFileName, slotFromPatternFileName } from "../src/formats/pads";
import { patternToSmf } from "../src/formats/smf";

describe("pads", () => {
  test("labels", () => {
    expect(padLabel(0)).toBe("A1");
    expect(padLabel(159)).toBe("J16");
    expect(parsePadLabel("c13")).toBe(44);
    expect(patternFileName(0)).toBe("PTN00001.BIN");
    expect(slotFromPatternFileName("PTN00160.BIN")).toBe(159);
  });
});

describe("patterns", () => {
  test("build lays out greedy fillers and trailer like a recording", () => {
    const p = buildPattern([{ tick: 8, pad: 0 }, { tick: 600, pad: 85, velocity: 90 }], 1);
    const bytes = serializePattern(p);
    // leading filler at tick 0 since nothing is on tick 0
    expect([...bytes.slice(0, 8)]).toEqual([8, 0x80, 0, 0, 0, 0, 0, 0]);
    expect(bytes[9]).toBe(0x2f); // A1
    // F6 = pad 85: group 1, index 5
    const ns = notes(p);
    expect(ns.map((n) => [n.tick, n.pad, n.velocity])).toEqual([[8, 0, 127], [600, 85, 90]]);
    expect([...p.trailer]).toEqual([1, 0, 0, 0, 0, 0x80, 1, 1]);
    expect(info(p).endTick).toBe(1920);
    // every delta fits a byte, total = end tick
    const total = p.records.reduce((t, r) => t + r[0]!, 0);
    expect(total).toBe(1920);
  });
  test("parse/serialize is byte exact, including unknown records", () => {
    const p = buildPattern([{ tick: 0, pad: 3 }], 2);
    const bytes = serializePattern(p);
    bytes[2 * 8 + 1] = 0x80; bytes[2 * 8 + 7] = 0xff; // a "marker" no-op
    expect([...serializePattern(parsePattern(bytes))]).toEqual([...bytes]);
  });
  test("grid renders hits per pad", () => {
    const g = renderGrid(buildPattern([{ tick: 0, pad: 0 }, { tick: 480, pad: 0, velocity: 60 }], 1), { 0: "KICK" });
    expect(g).toContain("A1  KICK         |x... o... .... ....|");
  });
  test("smf export has header and tempo", () => {
    const smf = patternToSmf(buildPattern([{ tick: 0, pad: 0 }], 1), 90);
    expect(new TextDecoder().decode(smf.slice(0, 4))).toBe("MThd");
    expect(smf.includes(0x51)).toBe(true);
  });
});

describe("padconf, chain, smp", () => {
  test("padconf round trip", () => {
    const names = new Array(160).fill("");
    names[0] = "KICK";
    names[159] = "LAST";
    const c = parsePadconf(buildPadconf({ name: "MY BEAT", tempo: 92.5, padNames: names }));
    expect(c.version).toBe(3);
    expect(c.name).toBe("MY BEAT");
    expect(c.tempo).toBe(92.5);
    expect(c.padNames[0]).toBe("KICK");
    expect(c.padNames[159]).toBe("LAST");
    expect(c.tempoSelect).toBe("project");
  });
  test("chain round trip", () => {
    const c = { repeat: "All", current: 0, patterns: [0, 0, 12] };
    expect(parseChain(buildChain(c))).toEqual(c);
    expect(parseChain(buildChain({ ...c, patterns: [] })).current).toBe(-1);
  });
  test("smp header md5 rule", () => {
    const h = buildSmpHeader(512000, 2);
    const full = new Uint8Array(512 + 512000 * 4);
    full.set(h);
    const i = parseSmpHeader(full);
    expect(i.hashOk).toBe(true);
    expect(i.frames).toBe(512000);
    expect(full.length).toBe(2048512); // matches BANK2-01.SMP in the RE notes
  });
});
