import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { FakeSp404 } from "../src/device/fake";
import { detectHit, Sp404Client } from "../src/device/client";
import { assertWritable } from "../src/device/safety";
import { WriteRefused } from "../src/errors";
import { parsePadconf } from "../src/formats/padconf";
import { buildPattern, serializePattern } from "../src/formats/pattern";
import { describeBlock, newSampleBlock, planEdit, word } from "../src/formats/padblock";
import { GLOBAL_TARGET } from "../src/protocol/control";
import { planSettings } from "../src/formats/project";
import { pcmToSmp } from "../src/audio/pcm";
import { onClock } from "./clock";
import { open, run } from "./run";

async function setup(opts: ConstructorParameters<typeof FakeSp404>[0] = {}) {
  const dev = new FakeSp404({ fragment: true, ...opts });
  const { value: client, close } = await open(Sp404Client.make(dev.connect(), { closeDelayMs: 0, settleMs: 5, timeoutMs: 1000 }));
  return { dev, client, close };
}

describe("client against the fake unit", () => {
  test("status", async () => {
    const { client, close } = await setup();
    const s = await run(client.status());
    expect(s.project).toBe(0);
    await close();
  });
  test("list, stat and read files", async () => {
    const { client, close } = await setup();
    const entries = await run(client.listDir("ROLAND/SP-404MKII/PROJECT_01"));
    expect(entries.map((e) => e.name)).toEqual(["PADCONF.BIN", "PICTURE", "PTN", "SMPL"]);
    expect(await run(client.stat("ROLAND/SP-404MKII/PROJECT_01/NOPE"))).toBeNull();
    const conf = parsePadconf(await run(client.readFile("ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN")));
    expect(conf.name).toBe("DEMO BEAT");
    expect(conf.padNames[0]).toBe("KICK DUSTY");
    // multi-chunk read (SMP > 20480 bytes)
    const smp = await run(client.readFile("ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-03.SMP"));
    expect(smp.length).toBe(512 + 14400 * 4);
    await close();
  });
  test("firmware files are refused before anything is sent", async () => {
    const { client, dev, close } = await setup();
    await expect(run(client.writeFile("SD:SP404MKII_APP1.bin", new Uint8Array(8)))).rejects.toBeInstanceOf(WriteRefused);
    await expect(run(client.deleteFile("SD:SP404MKII_APP0.bin"))).rejects.toBeInstanceOf(WriteRefused);
    expect(dev.writesSeen).toEqual([]);
    await close();
  });
  test("pattern write lands and verifies, with hot-load project switch", async () => {
    const { client, dev, close } = await setup();
    const data = new Uint8Array(70000).map((_, i) => i & 0xff); // spans several chunks
    data.set(serializePattern(buildPattern([{ tick: 0, pad: 0 }], 1)));
    await run(client.writePatternLive(1, "ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN", data));
    expect([...dev.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN")!]).toEqual([...data]);
    expect(dev.status.project).toBe(0); // switched back
    await close();
  });
  test("serial pad-hit detection", () => {
    const base = { project: 0, bank: 0, pad: 0, workingMode: 0 };
    expect(detectHit(undefined, { ...base, position: 100 })).toBe(0);
    expect(detectHit({ ...base, position: 5000 }, { ...base, position: 200 })).toBe(0);
    expect(detectHit({ ...base, position: 200 }, { ...base, position: 5000 })).toBeUndefined();
    expect(detectHit({ ...base, position: 200 }, { ...base, pad: 3, position: 9000 })).toBe(3);
    expect(detectHit({ ...base, position: 200 }, { ...base, position: null })).toBeUndefined();
  });
  test("serial hits arrive through polling", () => onClock(async (clock) => {
    const { client, dev, close } = await setup();
    const hits: number[] = [];
    client.onHit((h) => hits.push(h.pad));
    await run(client.setPollInterval(20));
    await run(client.start());
    await clock.pass(50);
    expect(hits).toEqual([]);
    dev.hit(4);
    await clock.pass(80);
    expect(hits).toEqual([4]);
    await clock.until(close());
  }));
});

describe("pads and projects over channel 5", () => {
  test("read a pad block, set parameters and a name", async () => {
    const { client, dev, close } = await setup();
    const a1 = await run(client.readPad(0));
    expect(describeBlock(a1, 2)).toMatchObject({ empty: false, name: "KICK DUSTY", level: 127, lengthFrames: 4800, start: 0, end: 4800 });
    const plan = planEdit(a1, { level: 90, pitchCoarse: -3, loop: true, playMode: "reverse", start: 100, chops: [2000, 1000], humanize: "med" }, 2);
    await run(client.setParams(0, plan.params));
    await run(client.setPadName(0, "KICK SOFT"));
    const after = await run(client.readPad(0));
    expect(describeBlock(after, 2)).toMatchObject({ name: "KICK SOFT", level: 90, pitchCoarse: -3, loop: true, playMode: "reverse", start: 100, chops: [1000, 2000], humanize: "med" });
    expect(word(after, 5)).toBe(0x7fffffff); // the unit reports loop-on this way
    expect(dev.padName(0)).toBe("KICK SOFT");
    await close();
  });
  test("one shot also clears gate and loop, like the official app", () => {
    const b = newSampleBlock(0, 512 + 4000, "X");
    const plan = planEdit(b, { oneShot: true }, 2);
    expect(plan.params.map((p) => p.id)).toEqual([0x70, 0x6a, 0x6b, 0x72]);
    expect(describeBlock(plan.next, 2)).toMatchObject({ oneShot: true, gate: false, loop: false });
    expect(() => planEdit(b, { level: 200 }, 2)).toThrow(RangeError);
    expect(() => planEdit(b, { end: 99999 }, 2)).toThrow(RangeError);
  });
  test("project settings: read, set tempo/bank params, rename", async () => {
    const { client, close } = await setup();
    const s = await run(client.projectSettings(1));
    expect(s).toMatchObject({ project: 1, name: "DEMO BEAT", tempo: 88, tempoSelect: "project" });
    expect(s.banks[0]).toMatchObject({ bank: "A", tempo: 88, protect: false });
    const plan = planSettings(s, { tempo: 92.5, tempoSelect: "bank", banks: [{ bank: "B", tempo: 140, volume: 100, protect: true }], name: "NEW BEAT" });
    await run(client.setParams(GLOBAL_TARGET, plan.params));
    await run(client.setProjectName(1, plan.name!));
    expect(await run(client.projectSettings(1))).toEqual(plan.next);
    await close();
  });
  test("load a sample onto an empty pad (import sequence), then edit it on the unit", async () => {
    const { client, dev, close } = await setup();
    const pcm = { rate: 48000, channels: 1, samples: new Int16Array(9600).map((_, i) => Math.round(Math.sin(i / 10) * 8000)) };
    const smp = pcmToSmp(pcm);
    const path = "ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-05.SMP";
    const b = await run(client.loadSample(4, path, smp, newSampleBlock(4, smp.length, "SINE")));
    expect(describeBlock(b, 1)).toMatchObject({ empty: false, name: "SINE", lengthFrames: 9600, end: 9600 });
    expect(dev.files.get(`dev:${path}`)!.length).toBe(smp.length);
    expect(dev.controlSeen).toEqual(expect.arrayContaining([0x91, 0x9d, 0x1e, 0x9f]));
    await run(client.padOperation("normalize", 4));
    await run(client.setParams(4, planEdit(b, { start: 4800 }, 1).params));
    await run(client.padOperation("truncate", 4));
    expect(describeBlock(await run(client.readPad(4)), 1)).toMatchObject({ lengthFrames: 4800, start: 0 });
    await run(client.movePad(4, 5, "overwrite"));
    expect(describeBlock(await run(client.readPad(4)), null).empty).toBe(true);
    expect(dev.files.has("dev:ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-06.SMP")).toBe(true);
    await run(client.deletePadSample(5));
    expect(describeBlock(await run(client.readPad(5)), null).empty).toBe(true);
    await expect(run(client.padOperation("normalize", 5))).rejects.toThrow(/empty/);
    await close();
  });
  test("pad state survives a project switch (saved to PADCONF.BIN like the unit)", async () => {
    const { client, close } = await setup();
    await run(client.setPadName(1, "SNARE 2"));
    await run(client.inProject(2, Effect.map(client.readPad(1), (b) => expect(describeBlock(b, null).empty).toBe(true))));
    expect(parsePadconf(await run(client.readFile("ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN"))).padNames[1]).toBe("SNARE 2");
    expect(describeBlock(await run(client.readPad(1)), 2).name).toBe("SNARE 2");
    await close();
  });
});

describe("write guard: only firmware and bootloader files are off limits", () => {
  const refuse = (p: string) => expect(run(assertWritable(p))).rejects.toBeInstanceOf(WriteRefused);
  test("firmware is never writable", async () => {
    for (const p of ["SD:SP404MKII_APP1.bin", "SD:SP404MKII_APP1W.bin", "SD:SP404MKII_APP0.bin", "SD:sp404mkii_app1u.bin", "SD:MIRXRT1060-EVK.bin", "QSPI.bin", "FCTRY/FACTORY.SVD", "SD:x.bin", "SD:sub/update.upd", "/SP404REMOTE//SD:SP404MKII_APP1.bin", "ROLAND/../SD:SP404MKII_APP1.bin"]) await refuse(p);
  });
  test("a name FAT stores as a firmware file's is refused too: it drops dots and spaces from the end", async () => {
    for (const p of ["SD:QSPI.bin.", "SD:_rec.bin ", "SD:x.bin..", "SD:update.upd. ", "SD:sub/update.upd.", "SD:FCTRY./x.dat", "QSPI.bin .", "SD:IMPORT/_norm.bin."]) await refuse(p);
    for (const p of ["SD:IMPORT/take 1 .wav", "SD:IMPORT/a.b.wav", "SD:IMPORT/bin./loop.wav"]) await run(assertWritable(p));
  });
  test("everything else is the agent's to change", async () => {
    for (const p of [
      "ROLAND/SP-404MKII/PROJECT_16/PTN/PTN00160.BIN", "ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_03.CHN", "SD:IMPORT/loop.wav",
      "ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN", "ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-01.SMP", "ROLAND/SP-404MKII/PROJECT_01/PICTURE/startup_1.bmp",
      "SD:IMPORT/sub/x.wav", "SD:BKUP/MyBackup/PADCONF.BIN",
    ]) await run(assertWritable(p));
  });
});
