import { describe, expect, test } from "bun:test";
import { FakeSp404 } from "../src/device/fake";
import { detectHit, Sp404Client } from "../src/device/client";
import { assertWritable, WriteRefused } from "../src/device/safety";
import { parsePadconf } from "../src/formats/padconf";
import { buildPattern, serializePattern } from "../src/formats/pattern";

const policy = { allowWrites: false, firmware: "stock" as const };

function setup(opts: ConstructorParameters<typeof FakeSp404>[0] = {}, allowWrites = false) {
  const dev = new FakeSp404({ fragment: true, ...opts });
  const client = new Sp404Client(dev.connect(), { policy: { ...policy, allowWrites }, closeDelayMs: 0, timeoutMs: 1000 });
  return { dev, client };
}

describe("client against the fake unit", () => {
  test("status", async () => {
    const { client } = setup();
    const s = await client.status();
    expect(s.project).toBe(0);
    await client.close();
  });
  test("list, stat and read files", async () => {
    const { client } = setup();
    const entries = await client.listDir("ROLAND/SP-404MKII/PROJECT_01");
    expect(entries.map((e) => e.name)).toEqual(["PADCONF.BIN", "PICTURE", "PTN", "SMPL"]);
    expect(await client.stat("ROLAND/SP-404MKII/PROJECT_01/NOPE")).toBeNull();
    const conf = parsePadconf(await client.readFile("ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN"));
    expect(conf.name).toBe("DEMO BEAT");
    expect(conf.padNames[0]).toBe("KICK DUSTY");
    // multi-chunk read (SMP > 20480 bytes)
    const smp = await client.readFile("ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-03.SMP");
    expect(smp.length).toBe(512 + 14400 * 4);
    await client.close();
  });
  test("writes are refused unless opted in", async () => {
    const { client, dev } = setup();
    const data = serializePattern(buildPattern([{ tick: 0, pad: 0 }], 1));
    await expect(client.writeFile("ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN", data)).rejects.toBeInstanceOf(WriteRefused);
    expect(dev.writesSeen).toEqual([]);
    await client.close();
  });
  test("opted-in pattern write lands and verifies, with hot-load project switch", async () => {
    const { client, dev } = setup({}, true);
    const data = new Uint8Array(70000).map((_, i) => i & 0xff); // spans several chunks
    data.set(serializePattern(buildPattern([{ tick: 0, pad: 0 }], 1)));
    await client.writePatternLive(1, "ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN", data);
    expect([...dev.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00005.BIN")!]).toEqual([...data]);
    expect(dev.status.project).toBe(0); // switched back
    await client.close();
  });
  test("serial pad-hit detection", () => {
    const base = { project: 0, bank: 0, pad: 0, workingMode: 0 };
    expect(detectHit(undefined, { ...base, position: 100 })).toBe(0);
    expect(detectHit({ ...base, position: 5000 }, { ...base, position: 200 })).toBe(0);
    expect(detectHit({ ...base, position: 200 }, { ...base, position: 5000 })).toBeUndefined();
    expect(detectHit({ ...base, position: 200 }, { ...base, pad: 3, position: 9000 })).toBe(3);
    expect(detectHit({ ...base, position: 200 }, { ...base, position: null })).toBeUndefined();
  });
  test("serial hits arrive through polling", async () => {
    const { client, dev } = setup();
    const hits: number[] = [];
    client.onHit((h) => hits.push(h.pad));
    client.setPollInterval(20);
    client.start();
    await Bun.sleep(50);
    dev.hit(4);
    await Bun.sleep(80);
    expect(hits).toContain(4);
    await client.close();
  });
});

describe("write guard", () => {
  const on = { allowWrites: true, firmware: "stock" as const };
  const refuse = (p: string, pol = on as Parameters<typeof assertWritable>[2]) => expect(() => assertWritable(p, 100, pol)).toThrow(WriteRefused);
  test("firmware is never writable", () => {
    for (const p of ["SD:SP404MKII_APP1.bin", "SD:SP404MKII_APP1W.bin", "SD:SP404MKII_APP0.bin", "SD:MIRXRT1060-EVK.bin", "QSPI.bin", "FCTRY/FACTORY.SVD", "SD:IMPORT/x.bin", "/SP404REMOTE//SD:SP404MKII_APP1.bin"]) refuse(p);
  });
  test("allowlist", () => {
    assertWritable("ROLAND/SP-404MKII/PROJECT_16/PTN/PTN00160.BIN", 100, on);
    assertWritable("ROLAND/SP-404MKII/PROJECT_01/PTN/PATTERNCHAIN_03.CHN", 100, on);
    assertWritable("SD:IMPORT/loop.wav", 100, on);
    refuse("ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN");
    refuse("ROLAND/SP-404MKII/PROJECT_17/PTN/PTN00001.BIN");
    refuse("ROLAND/SP-404MKII/PROJECT_01/SMPL/BANK1-01.SMP");
    refuse("ROLAND/SP-404MKII/PROJECT_01/PTN/../PADCONF.BIN");
    refuse("SD:IMPORT/sub/x.wav");
  });
  test("opt-in and firmware mode", () => {
    refuse("SD:IMPORT/loop.wav", { allowWrites: false, firmware: "stock" });
    refuse("ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN", { allowWrites: true, firmware: "doomos" });
    refuse("ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN", { allowWrites: true, firmware: "unknown" });
    assertWritable("ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN", 100, { allowWrites: true, firmware: "doomos", allowDoomosPatternWrites: true });
    assertWritable("SD:IMPORT/loop.wav", 100, { allowWrites: true, firmware: "doomos" });
  });
});
