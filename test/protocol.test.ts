import { describe, expect, test } from "bun:test";
import { decodeSeptets, encodeLength, encodeSeptets, FLAG_LAST, isLast } from "../src/protocol/septet";
import { Deframer, encodeMessage, longMessage, shortMessage, CH_CONTROL, CH_FILE } from "../src/protocol/frame";
import { parseReply, remotePath, req, statusReply, dataReply, parseRequest, parseDirEntry, encodeDirEntry, parseStat, encodeStat } from "../src/protocol/fileapi";
import { encodeStatus, parseStatus } from "../src/protocol/control";

describe("septets", () => {
  test("documented examples", () => {
    expect(encodeSeptets(-1)).toEqual([0x7f, 0x7f, 0x7f, 0x7f, 0x7f]);
    expect(encodeSeptets(0x8043cde8 | 0)).toEqual([0x78, 0x02, 0x0f, 0x1b, 0x68]);
    expect(decodeSeptets(Uint8Array.from([0x7f, 0x7f, 0x7f, 0x7f, 0x7f])).signed).toBe(-1);
  });
  test("round trip", () => {
    for (const v of [0, 1, 127, 128, 20480, 2 ** 31 - 1, -2, -(2 ** 31)]) expect(decodeSeptets(Uint8Array.from(encodeSeptets(v))).signed).toBe(v);
  });
  test("flags", () => {
    const s = decodeSeptets(Uint8Array.from(encodeLength(20480, FLAG_LAST)));
    expect(s.unsigned).toBe(20480);
    expect(isLast(s)).toBe(true);
    expect(isLast(decodeSeptets(Uint8Array.from(encodeLength(5))))).toBe(false);
  });
});

describe("framing", () => {
  test("short message layout", () => {
    const b = encodeMessage(shortMessage(CH_CONTROL, [0xfe, 0x66, 0x00]));
    expect([...b]).toEqual([0x12, 0x60, 0xe0, 0x05, 0xfe, 0x66, 0x00, 0, 0, 0, 0, 3]);
  });
  test("long message layout", () => {
    const b = encodeMessage(longMessage(CH_FILE, [1, 2, 3, 4, 5, 6, 7, 8]));
    expect(b.length).toBe(24);
    expect(b[0]).toBe(0x13);
    expect(b[12]).toBe(8);
  });
  test("deframes split, packed and noisy streams", () => {
    const msgs = [shortMessage(CH_CONTROL, [1, 2]), longMessage(CH_FILE, new Array(300).fill(9)), shortMessage(CH_CONTROL, [])];
    const stream = Uint8Array.from([0x00, 0xff, ...msgs.flatMap((m) => [...encodeMessage(m)])]);
    const d = new Deframer();
    const out = [];
    for (let i = 0; i < stream.length; i += 7) {
      d.push(stream.slice(i, i + 7));
      out.push(...d.drain());
    }
    expect(out.map((m) => m.payload.length)).toEqual([2, 300, 0]);
    expect(d.skipped).toBe(2);
  });
});

describe("file API", () => {
  test("paths route to the right volume", () => {
    expect(remotePath("ROLAND/SP-404MKII")).toBe("/SP404REMOTE///ROLAND/SP-404MKII");
    expect(remotePath("SD:IMPORT/a.wav")).toBe("/IMPORT/a.wav");
  });
  test("request shape", () => {
    const p = req.close(5);
    expect([...p]).toEqual([0xf0, 0x41, 0x7a, 0x03, 0x03, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0xf7]);
    const r = parseRequest(req.open("ROLAND", 0x602));
    expect(r.first).toBe(0x602);
    expect(new TextDecoder().decode(r.tail)).toBe("/SP404REMOTE///ROLAND\0");
  });
  test("replies", () => {
    expect(parseReply(statusReply(-1, 2))).toEqual({ type: "status", result: -1, extra: 2 });
    const d = parseReply(dataReply(3, Uint8Array.from([1, 2, 3]), true));
    expect(d.type === "data" && d.last && [...d.data]).toEqual([1, 2, 3]);
    expect(parseDirEntry(encodeDirEntry("PTN", true))).toEqual({ name: "PTN", isDir: true });
    expect(parseStat(encodeStat(52000, false))).toEqual({ mode: 0x81ff, size: 52000, isDir: false });
  });
});

describe("status", () => {
  test("round trip", () => {
    const s = { project: 5, bank: 2, pad: 7, position: 154096, workingMode: 0 };
    expect(parseStatus(encodeStatus(s))).toEqual(s);
    expect(parseStatus(encodeStatus({ ...s, position: null }))!.position).toBeNull();
  });
});
