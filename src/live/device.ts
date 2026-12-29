/**
 * Opening the unit: the USB serial link (file API + status) and the USB MIDI port. Shared by the CLI and the MCP server. `fake` swaps in the simulated unit.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { Sp404Client } from "../device/client";
import { FakeSp404 } from "../device/fake";
import { unknownProjectEntries } from "../device/firmware";
import type { FirmwareMode } from "../device/safety";
import { findSerialPorts, SerialTransport, serialOpenHint, type Transport } from "../device/transport";
import { parsePadconf } from "../formats/padconf";
import { projectDir, slotFromPatternFileName } from "../formats/pads";
import { parsePattern, type Pattern } from "../formats/pattern";
import { findSp404Midi, midiOpenHint, openRawMidi, type MidiPort } from "../midi/io";
import type { MidiMapOptions } from "../midi/map";

export interface DeviceOptions {
  fake?: boolean;
  firmware: FirmwareMode | "auto";
  port?: string;
  midi?: string;
  midiMap: MidiMapOptions;
  /** "required" throws without a unit, "optional" carries on without one, "off" never opens it. */
  serial?: "required" | "optional" | "off";
  /** Diagnostics (stderr; never stdout, which carries MCP traffic). */
  log?: (msg: string) => void;
  /** With fake: keep the simulated unit in this folder between runs. */
  fakeStateDir?: string;
}

export class DeviceUnavailable extends Error {}

export interface Device {
  client: Sp404Client | null;
  fake: FakeSp404 | null;
  firmware: FirmwareMode;
  serialPath: string | null;
  /** Save the simulated unit, if it's kept between runs (no-op for a real unit). */
  persist(): void;
  /**
   * Pick up the simulated unit as another process last saved it (an MCP server and a `call` side
   * by side), like a real unit, which has one state whoever talks to it. No-op for a real unit.
   */
  refresh(): void;
  close(): Promise<void>;
}

/** The USB paths (sysfs, /dev/ttyACM*, ALSA rawmidi, stty -F) are Linux-only; fake works anywhere. */
export function hardwareSupported(): boolean {
  return process.platform === "linux";
}

export async function openDevice(o: DeviceOptions, fake?: FakeSp404): Promise<Device> {
  const mode = o.serial ?? "required";
  const log = o.log ?? (() => {});
  let transport: Transport | undefined;
  let serialPath: string | null = null;
  if (o.fake) {
    const fo = { doomos: o.firmware === "doomos", midiMap: o.midiMap };
    fake ??= (o.fakeStateDir ? FakeSp404.loadFrom(o.fakeStateDir, fo) : null) ?? new FakeSp404(fo);
    if (mode !== "off") { transport = fake.connect(); serialPath = "(simulated)"; }
  } else if (mode !== "off") {
    if (!hardwareSupported()) {
      const msg = `a real unit needs Linux. Use --fake to try the simulated unit.`;
      if (mode === "required") throw new DeviceUnavailable(msg);
      log(msg);
    } else {
      const port = o.port ?? findSerialPorts()[0]?.path;
      if (!port) {
        const msg = "no SP-404MKII found. Plug it in with USB-C (no hub), power it on, and run `404-agent doctor`.";
        if (mode === "required") throw new DeviceUnavailable(msg);
        log(`(${msg})`);
      } else {
        try {
          transport = await SerialTransport.open(port);
          serialPath = port;
        } catch (e) {
          const msg = `could not open ${port}: ${(e as Error).message}. ${serialOpenHint(e)}`;
          if (mode === "required") throw new DeviceUnavailable(msg);
          log(`(${msg})`);
        }
      }
    }
  }
  const client = transport ? new Sp404Client(transport, { closeDelayMs: o.fake ? 0 : 3000, settleMs: o.fake ? 0 : 150 }) : null;
  const firmware = await resolveFirmware(o.firmware, client);
  const dir = fake && o.fakeStateDir;
  const stamp = () => { try { const st = statSync(join(dir as string, "unit.json")); return `${st.mtimeMs}:${st.ino}`; } catch { return ""; } };
  let seen = dir ? stamp() : "";
  // What was last loaded or saved: closing saves only if the unit changed since (a status call shouldn't).
  let print = dir ? fake!.fingerprint() : "";
  const persist = () => { if (dir) { fake!.saveTo(dir); seen = stamp(); print = fake!.fingerprint(); } };
  const refresh = () => {
    // Never swap the unit out from under a file read or write.
    if (!dir || fake!.busy) return;
    const now = stamp();
    if (!now || now === seen) return;
    const saved = FakeSp404.loadFrom(dir, { doomos: o.firmware === "doomos", midiMap: o.midiMap });
    if (saved) { fake!.adopt(saved); print = fake!.fingerprint(); }
    seen = now;
  };
  return {
    client, fake: fake ?? null, firmware, serialPath, persist, refresh,
    close: async () => { if (dir && fake!.fingerprint() !== print) persist(); await client?.close(); },
  };
}

/** Explicit setting wins. "auto" looks for non-stock data in the current project; it can't prove stock. */
export async function resolveFirmware(setting: FirmwareMode | "auto", client: Sp404Client | null): Promise<FirmwareMode> {
  if (setting !== "auto") return setting;
  if (!client) return "unknown";
  try {
    const st = await client.status();
    const names = (await client.listDir(projectDir(st.project + 1))).map((e) => e.name);
    if (unknownProjectEntries(names).length) return "doomos";
  } catch {}
  return "unknown";
}

/** Open the unit's USB MIDI port (or the simulated one). Returns null, with a logged hint, if it can't. */
export function openMidiPort(o: Pick<DeviceOptions, "midi" | "log">, fake: FakeSp404 | null): MidiPort | null {
  if (fake) return fake.midiPort();
  if (!hardwareSupported()) return null;
  const path = o.midi ?? findSp404Midi()?.path;
  if (!path) return null;
  try {
    return openRawMidi(path);
  } catch (e) {
    o.log?.(`(could not open MIDI ${path}: ${(e as Error).message}. ${midiOpenHint(e)})`);
    return null;
  }
}

export interface ProjectContext {
  project: number;
  name: string | null;
  tempo: number;
  /** Index 0 = A1; empty string for unnamed pads. */
  padNames: string[];
  patterns: Array<{ slot: number; file: string; pattern: Pattern | null }>;
  /** Entries stock firmware isn't known to write (DOOM OS data?). */
  nonStock: string[];
}

/** Read a project's settings, pad names and pattern list. `maxPatterns` limits how many are parsed. */
export async function loadProject(client: Sp404Client, project1: number, maxPatterns = 16): Promise<ProjectContext> {
  const ctx: ProjectContext = { project: project1, name: null, tempo: 90, padNames: new Array(160).fill(""), patterns: [], nonStock: [] };
  const base = projectDir(project1);
  if (!(await client.stat(base))) return ctx;
  ctx.nonStock = unknownProjectEntries((await client.listDir(base)).map((e) => e.name));
  if (await client.stat(`${base}/PADCONF.BIN`)) {
    const c = parsePadconf(await client.readFile(`${base}/PADCONF.BIN`));
    Object.assign(ctx, { name: c.name, tempo: c.tempo, padNames: c.padNames });
  }
  if (await client.stat(`${base}/PTN`)) {
    for (const e of await client.listDir(`${base}/PTN`)) {
      const slot = slotFromPatternFileName(e.name);
      if (slot === undefined) continue;
      let pattern: Pattern | null = null;
      if (ctx.patterns.filter((p) => p.pattern).length < maxPatterns) {
        try { pattern = parsePattern(await client.readFile(`${base}/PTN/${e.name}`)); } catch {}
      }
      ctx.patterns.push({ slot, file: `${base}/PTN/${e.name}`, pattern });
    }
  }
  return ctx;
}
