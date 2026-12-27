/**
 * Opening the unit: the USB serial link (file API + status), the USB MIDI port, and the
 * write policy. Shared by the CLI and the MCP server. `fake` swaps in the simulated unit.
 */
import { Sp404Client } from "../device/client";
import { FakeSp404 } from "../device/fake";
import { unknownProjectEntries } from "../device/firmware";
import type { FirmwareMode, WritePolicy } from "../device/safety";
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
  allowWrites: boolean;
  allowDoomosPatternWrites: boolean;
  /** "required" throws without a unit, "optional" carries on without one, "off" never opens it. */
  serial?: "required" | "optional" | "off";
  /** Diagnostics (stderr; never stdout, which carries MCP traffic). */
  log?: (msg: string) => void;
}

export class DeviceUnavailable extends Error {}

export interface Device {
  client: Sp404Client | null;
  fake: FakeSp404 | null;
  firmware: FirmwareMode;
  policy: WritePolicy;
  serialPath: string | null;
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
    fake ??= new FakeSp404({ doomos: o.firmware === "doomos", midiMap: o.midiMap });
    if (mode !== "off") { transport = fake.connect(); serialPath = "(simulated)"; }
  } else if (mode !== "off") {
    if (!hardwareSupported()) {
      const msg = `talking to a real unit needs Linux (this is ${process.platform}); use --fake to try 404-agent without hardware`;
      if (mode === "required") throw new DeviceUnavailable(msg);
      log(msg);
    } else {
      const port = o.port ?? findSerialPorts()[0]?.path;
      if (!port) {
        const msg = "no SP-404MKII serial port found. Plug the unit in over USB-C (no hub), power it on, and run `404-agent doctor`. Use --fake to try without hardware.";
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
  const policy: WritePolicy = { allowWrites: o.allowWrites, firmware: "unknown", allowDoomosPatternWrites: o.allowDoomosPatternWrites };
  const client = transport ? new Sp404Client(transport, { policy, closeDelayMs: o.fake ? 0 : 3000 }) : null;
  const firmware = await resolveFirmware(o.firmware, client);
  policy.firmware = firmware;
  return { client, fake: fake ?? null, firmware, policy, serialPath, close: async () => { await client?.close(); } };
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
