/** The ports on macOS and Windows: the real helper program (native/), and what 404-agent makes of it. unplug.test.ts goes through it there too. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHelped, parseList, playHelped, usbPorts } from "../src/device/usb";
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

/** What the helper is given to play, with a stand-in for it. Windows only starts real programs. */
describe.if(!windows)("playing through the helper", () => {
  const withStandIn = async (script: string, use: (dir: string) => Promise<void>) => {
    const d = mkdtempSync(join(dir, "play-")), file = join(d, "helper"), was = process.env.SP404_AGENT_USB;
    writeFileSync(file, `#!/bin/sh\ncd '${d}'\n${script}\n`);
    chmodSync(file, 0o755);
    process.env.SP404_AGENT_USB = file;
    try { await use(d); } finally { if (was === undefined) delete process.env.SP404_AGENT_USB; else process.env.SP404_AGENT_USB = was; }
  };
  const pieces = (n: number) => Array.from({ length: n }, (_, i) => new Uint8Array(50_000).fill(i)).values();

  test("it gets all of the sound, and its stdin stays open until it has played it", () => withStandIn('echo "$1 $2 $3" > args; head -c "$3" > sound; (cat; echo closed > closed) <&0 & until test -e played; do sleep 0.01; done; test ! -e closed', async (d) => {
    const playing = playHelped("SP-404MKII", pieces(40), 2_000_000, new AbortController().signal);
    await until(() => existsSync(join(d, "sound")) && statSync(join(d, "sound")).size === 2_000_000, () => "all of the sound");
    await pause(50);
    writeFileSync(join(d, "played"), "");
    await playing;
    expect(readFileSync(join(d, "args"), "utf8")).toBe("play SP-404MKII 2000000\n");
    expect(Buffer.compare(readFileSync(join(d, "sound")), Buffer.concat([...pieces(40)]))).toBe(0);
  }));

  test("stopping ends it at once, however much is left, and what it says when it fails gets through", async () => {
    await withStandIn("echo $$ > pid; exec sleep 600", async (d) => {
      const stop = new AbortController();
      const playing = playHelped("SP-404MKII", pieces(1000), 50_000_000, stop.signal);
      await until(() => existsSync(join(d, "pid")) && readFileSync(join(d, "pid"), "utf8") !== "", () => "the player to start");
      stop.abort();
      await playing;
      expect(() => process.kill(Number(readFileSync(join(d, "pid"), "utf8")), 0)).toThrow();
    });
    await withStandIn("echo 'it stopped playing' >&2; exit 4", async () => {
      expect(await playHelped("SP-404MKII", pieces(100), 5_000_000, new AbortController().signal).catch((e) => e)).toMatchObject({ message: "it stopped playing", code: "ENOENT" });
    });
  });
});

/** Some computers have none, like most CI machines. */
const speaker = helped ? (() => { try { return usbPorts().find((p) => p.kind === "speaker")?.path; } catch { return undefined; } })() : undefined;
describe.if(helped)("the helper", () => {
  test("lists what's there, and says why a port won't open", async () => {
    expect(Array.isArray(usbPorts())).toBe(true);
    expect(await openHelped("serial", windows ? "\\\\.\\COM250" : join(dir, "nothing")).catch((e) => e)).toMatchObject({ code: "ENOENT" });
    expect(await openHelped("midi", "No such port").catch((e) => e)).toMatchObject({ code: "ENOENT" });
    expect(await playHelped("No such speaker", [new Uint8Array(4)].values(), 4, new AbortController().signal).catch((e) => e)).toMatchObject({ code: "ENOENT" });
  });

  test.if(!!speaker)("plays through a sound output to the end", async () => {
    await playHelped(speaker!, Array.from({ length: 30 }, () => new Uint8Array(4800)).values(), 30 * 4800, new AbortController().signal);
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
