/** The ports on macOS and Windows: the real helper program (native/), and what 404-agent makes of it. unplug.test.ts goes through it there too. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHelped, parseList, usbPorts } from "../src/device/usb";
import { linkSocket } from "../src/link/release";
import { plist } from "../src/link/launchd";
import { keepFile } from "../src/link/startup";
import { beside } from "../src/self";
import { PluggedUnit } from "./plugged";
import { pause, until } from "./wait";

setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), "404-agent-usb-"));
const mac = process.platform === "darwin", windows = process.platform === "win32", helped = mac || windows;
const CHILD = join(import.meta.dir, "usb-child.ts");
const ended: Array<() => unknown> = [];
afterAll(async () => { for (const end of ended) await end(); });

test("the list of ports, with odd names and Windows line ends", () => {
  expect(parseList("serial\t\\\\.\\COM5\t0582:02e7\tSP-404MKII\r\nmidi\tSP-404MKII\t\t\r\naudio\tMikrofon (Größe 2)\t\t\n\nnoise\n")).toEqual([
    { kind: "serial", path: "\\\\.\\COM5", ids: "0582:02e7", product: "SP-404MKII" },
    { kind: "midi", path: "SP-404MKII", ids: "", product: "" },
    { kind: "audio", path: "Mikrofon (Größe 2)", ids: "", product: "" },
  ]);
});

test("where the link listens fits what each system takes", () => {
  const home = `/Users/${"long".repeat(30)}/.404-agent`;
  expect(linkSocket("/home/me/.404-agent", "linux")).toBe(join("/home/me/.404-agent", "link.sock"));
  expect(Buffer.byteLength(linkSocket(home, "darwin"))).toBeLessThan(104);
  // One for each home folder, however it's written.
  expect(linkSocket("C:\\Users\\Me\\.404-agent", "win32")).toStartWith("\\\\.\\pipe\\");
  expect(linkSocket(home, "win32")).not.toBe(linkSocket(`${home}2`, "win32"));
});

describe.if(helped)("the helper", () => {
  test("lists what's there, and says why a port won't open", async () => {
    expect(Array.isArray(usbPorts())).toBe(true);
    expect(await openHelped("serial", windows ? "\\\\.\\COM250" : join(dir, "nothing")).catch((e) => e)).toMatchObject({ code: "ENOENT" });
    expect(await openHelped("midi", "No such port").catch((e) => e)).toMatchObject({ code: "ENOENT" });
  });

  test("a port that's open is busy for others, and free once it's closed", async () => {
    const unit = new PluggedUnit(dir);
    ended.push(() => unit.end());
    await unit.plug();
    const first = await openHelped("serial", unit.serial);
    // A named pipe, which stands in for a COM port in these tests, takes more than one.
    if (mac) expect(await openHelped("serial", unit.serial).catch((e) => e)).toMatchObject({ code: "EBUSY" });
    await first.close();
    expect(() => first.write(Uint8Array.of(1))).toThrow("closed");
    await (await openHelped("serial", unit.serial)).close();
    await unit.unplug();
  });

  test("it ends when 404-agent is killed, so the port isn't left taken", async () => {
    const unit = new PluggedUnit(dir);
    ended.push(() => unit.end());
    await unit.plug();
    const holder = Bun.spawn([process.execPath, CHILD, "hold", unit.serial], { stdout: "pipe", stderr: "inherit" });
    const said = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(said.value)).toContain("open");
    holder.kill("SIGKILL");
    await holder.exited;
    await until(async () => { try { await (await openHelped("serial", unit.serial)).close(); return true; } catch { return false; } }, () => "the port to be free");
    await unit.unplug();
  });
});

/** Needs a Mac's MIDI service: a 404 that only CoreMIDI knows about, made by another program. */
describe.if(mac)("MIDI on macOS", () => {
  test("hears and plays a port by name, whole messages only, and notices when it's gone", async () => {
    const program = join(dir, "virtual-midi");
    const cc = Bun.spawnSync(["clang", join(import.meta.dir, "virtual-midi.c"), "-o", program, "-framework", "CoreMIDI", "-framework", "CoreFoundation"], { stderr: "inherit" });
    expect(cc.exitCode).toBe(0);
    const name = `SP-404 test ${process.pid}`;
    const unit = Bun.spawn([program, name], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    ended.push(() => unit.kill());
    const played: number[] = [];
    void (async () => { for await (const b of unit.stdout) played.push(...b); })();
    await until(() => usbPorts().some((p) => p.kind === "midi" && p.path === name), () => "the MIDI port");

    const port = await openHelped("midi", name), heard: number[] = [];
    let gone = "";
    port.onData((b) => heard.push(...b));
    port.onLost((why) => { gone = why; });
    await pause(200);
    unit.stdin.write(Uint8Array.of(0x99, 36, 100, 0x89, 36, 0));
    unit.stdin.flush();
    await until(() => heard.length >= 6, () => `what it plays, got ${heard}`);
    expect(heard).toEqual([0x99, 36, 100, 0x89, 36, 0]);

    // A message in two halves, running status, a clock in the middle of a message, and a long one.
    const sysex = [0xf0, ...Array.from({ length: 300 }, (_, i) => i % 128), 0xf7];
    port.write(Uint8Array.of(0x90, 60));
    port.write(Uint8Array.of(100, 62, 0xf8, 101));
    port.write(Uint8Array.from(sysex));
    const want = [0x90, 60, 100, 0xf8, 0x90, 62, 101, ...sysex];
    await until(() => played.length >= want.length, () => `all of it, got ${played}`);
    expect(played).toEqual(want);

    unit.kill();
    await until(() => !!gone, () => "it to notice");
    await port.close();
  });
});

describe.if(windows)("the background link on Windows", () => {
  const setup = (...command: string[]) => {
    const home = mkdtempSync(join(dir, "k ü-")), log = join(home, "link.log"), file = join(home, "link.txt");
    writeFileSync(file, keepFile(log, [process.execPath, CHILD, ...command], { GREETING: "hallo ü" }));
    const said = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    // Detached, as startup.ts does: Windows turns Ctrl-C off for what is started that way.
    const keeper = Bun.spawn([beside("404-agent-usb"), "keep", file], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    ended.push(() => keeper.kill());
    const stop = async () => { const p = Bun.spawn([beside("404-agent-usb"), "stop", file]); return p.exited; };
    return { said, keeper, stop };
  };

  test("runs a command with its arguments and settings as they are, and lets it finish when it's stopped", async () => {
    const { said, keeper, stop } = setup("until-stopped", 'a "b" \\', "");
    await until(() => said().includes("]"), () => `it to start: ${said()}`);
    expect(JSON.parse(said().split("\n")[0]!)).toEqual(["hallo ü", 'a "b" \\', ""]);
    expect(await stop()).toBe(0);
    expect(said()).toContain("done");
    await keeper.exited;
    expect(await stop()).toBe(4);
  });

  test("starts it again when it fails, and not when it ends by itself", async () => {
    const { said, keeper } = setup("fail-once", join(dir, "failed-once"));
    await keeper.exited;
    expect(said().match(/start/g)).toHaveLength(2);
  });
});

test.if(mac)("launchd takes the background link's settings, whatever is in them", () => {
  const file = join(dir, "link.plist"), command = ["/Applications/a & b/404-agent", "link", "<x>", "--server", "http://127.0.0.1:1"];
  writeFileSync(file, plist(command, { PATH: "/usr/bin:/a&b" }));
  const read = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", file]);
  expect(JSON.parse(read.stdout.toString())).toMatchObject({ ProgramArguments: command, EnvironmentVariables: { PATH: "/usr/bin:/a&b" }, RunAtLoad: true, KeepAlive: { SuccessfulExit: false } });
});
