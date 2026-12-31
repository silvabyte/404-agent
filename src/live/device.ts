/**
 * Opening the unit: the USB serial link (file API + status) and the USB MIDI port. Shared by the CLI and the MCP server. `fake` swaps in the simulated unit.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { Effect, type Scope } from "effect";
import { attempt, DeviceUnavailable, messageOf, type Problem, type UnitError, type WriteRefused } from "../errors";
import { Sp404Client } from "../device/client";
import { FakeSp404 } from "../device/fake";
import { unknownProjectEntries } from "../device/firmware";
import type { FirmwareMode } from "../device/safety";
import { keepLooking, pathThere } from "../device/usb";
import { findSerialPorts, openSerial, serialOpenHint, type Transport } from "../device/transport";
import { readPadNames } from "./view";
import type { ProjectSettings } from "../formats/project";
import { projectDir, slotFromPatternFileName } from "../formats/pads";
import { parsePattern, type Pattern } from "../formats/pattern";
import { findSp404Midi, midiOpenHint, midiThere, openRawMidi, type MidiPort } from "../midi/io";
import type { MidiMapOptions } from "../midi/map";
import type { Recorder } from "../sessions/recorder";
import { recordSerial } from "../sessions/wire";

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
  /** Writes down what goes to and from the unit for each call. */
  recorder?: Recorder;
  /** With fake: keep the simulated unit in this folder between runs. */
  fakeStateDir?: string;
}

export interface Device {
  client: Sp404Client | null;
  fake: FakeSp404 | null;
  firmware: FirmwareMode;
  serialPath: string | null;
  /** Save the simulated unit, if it's kept between runs (no-op for a real unit). */
  persist: Effect.Effect<void, Problem | WriteRefused>;
  /**
   * Pick up the simulated unit as another process last saved it (an MCP server and a `call` side
   * by side), like a real unit, which has one state whoever talks to it. No-op for a real unit.
   */
  refresh: Effect.Effect<void, Problem | WriteRefused>;
}

/** Open the unit for as long as the scope lasts. */
export const openDevice = Effect.fnUntraced(function* (o: DeviceOptions, simulated?: FakeSp404): Effect.fn.Return<Device, UnitError, Scope.Scope> {
  const mode = o.serial ?? "required";
  const log = o.log ?? (() => {});
  const fake = o.fake ? simulated ?? (yield* attempt(() => openSimulated(o))) : null;
  const link = mode === "off" ? null : yield* (fake ? connectSimulated(fake) : connectSerial(o)).pipe(
    // Without a unit, "optional" says why and carries on.
    Effect.catchTag("DeviceUnavailable", (e) => (mode === "required" ? Effect.fail(e) : Effect.sync(() => { log(`(${e.message})`); return null; }))),
  );
  const kept = fake && o.fakeStateDir ? keepSimulated(fake, o.fakeStateDir, o) : null;
  if (kept) yield* Effect.addFinalizer(() => kept.saveIfChanged.pipe(Effect.catch((e) => Effect.sync(() => log(`(could not save the simulated unit: ${e.message})`)))));
  const client = link ? yield* Sp404Client.make(o.recorder ? recordSerial(link.transport, o.recorder) : link.transport, { closeDelayMs: o.fake ? 0 : 3000, settleMs: o.fake ? 0 : 150 }) : null;
  return {
    client, fake, serialPath: link?.path ?? null,
    firmware: yield* resolveFirmware(o.firmware, client),
    persist: kept?.save ?? Effect.void,
    refresh: kept?.refresh ?? Effect.void,
  };
});

interface SerialLink { transport: Transport; path: string }

const connectSerial = Effect.fnUntraced(function* (o: DeviceOptions): Effect.fn.Return<SerialLink, DeviceUnavailable, Scope.Scope> {
  const path = o.port ?? (yield* Effect.try({ try: () => findSerialPorts()[0]?.path, catch: (e) => new DeviceUnavailable({ message: messageOf(e) }) }));
  if (!path) return yield* new DeviceUnavailable({ message: "no SP-404MKII found. Plug it in with USB-C (no hub), power it on, and run `404-agent doctor`." });
  const transport = yield* openSerial(path).pipe(
    Effect.mapError((e) => new DeviceUnavailable({ message: `could not open ${path}: ${e.message}. ${serialOpenHint(e.cause)}` })),
  );
  return { transport, path };
});

const connectSimulated = (fake: FakeSp404): Effect.Effect<SerialLink, DeviceUnavailable, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({ try: () => ({ transport: fake.connect(), path: "(simulated)" }), catch: (e) => new DeviceUnavailable({ message: messageOf(e) }) }),
    (l) => Effect.promise(() => l.transport.close()),
  );

const fakeOptions = (o: DeviceOptions) => ({ doomos: o.firmware === "doomos", midiMap: o.midiMap });

function openSimulated(o: DeviceOptions): FakeSp404 {
  return (o.fakeStateDir ? FakeSp404.loadFrom(o.fakeStateDir, fakeOptions(o)) : null) ?? new FakeSp404(fakeOptions(o));
}

/** The simulated unit's folder, shared with other 404-agent processes. */
function keepSimulated(fake: FakeSp404, dir: string, o: DeviceOptions) {
  const stamp = () => { try { const st = statSync(join(dir, "unit.json")); return `${st.mtimeMs}:${st.ino}`; } catch { return ""; } };
  let seen = stamp();
  // What was last loaded or saved: closing saves only if the unit changed since (a status call shouldn't).
  let print = fake.fingerprint();
  const save = () => { fake.saveTo(dir); seen = stamp(); print = fake.fingerprint(); };
  const refresh = () => {
    // Never swap the unit out from under a file read or write.
    if (fake.busy) return;
    const now = stamp();
    if (!now || now === seen) return;
    const saved = FakeSp404.loadFrom(dir, fakeOptions(o));
    if (saved) { fake.adopt(saved); print = fake.fingerprint(); }
    seen = now;
  };
  return { save: attempt(save), refresh: attempt(refresh), saveIfChanged: attempt(() => { if (fake.fingerprint() !== print) save(); }) };
}

/** Explicit setting wins. "auto" looks for non-stock data in the current project; it can't prove stock. */
export function resolveFirmware(setting: FirmwareMode | "auto", client: Sp404Client | null): Effect.Effect<FirmwareMode> {
  if (setting !== "auto") return Effect.succeed(setting);
  if (!client) return Effect.succeed("unknown");
  return Effect.gen(function* () {
    const st = yield* client.status();
    const names = (yield* client.listDir(projectDir(st.project + 1))).map((e) => e.name);
    return unknownProjectEntries(names).length ? ("doomos" as const) : ("unknown" as const);
  }).pipe(Effect.orElseSucceed(() => "unknown" as const));
}

/** Open the unit's USB MIDI port (or the simulated one). Null, with a logged hint, if it can't. */
export function openMidiPort(o: Pick<DeviceOptions, "midi" | "log">, fake: FakeSp404 | null): Effect.Effect<MidiPort | null, never, Scope.Scope> {
  if (fake) return Effect.acquireRelease(attempt(() => fake.midiPort()), (p) => Effect.promise(() => p.close())).pipe(Effect.orElseSucceed(() => null));
  return attempt(() => o.midi ?? findSp404Midi()?.path).pipe(
    Effect.catch((e) => Effect.sync(() => { o.log?.(`(${e.message})`); return undefined; })),
    Effect.flatMap((path) => (!path ? Effect.succeed(null) : openRawMidi(path).pipe(
      Effect.catch((e) => Effect.sync(() => { o.log?.(`(could not open MIDI ${path}: ${e.message}. ${midiOpenHint(e.cause)})`); return null; })),
    ))),
  );
}

/** Is the 404 plugged in? With a port of your own choice: is that there? */
export function serialThere(port?: string): boolean {
  if (!port) return findSerialPorts(true).length > 0;
  // Windows has COM ports as names, not files.
  const com = /^(?:\\\\\.\\)?(COM\d+)$/i.exec(port)?.[1]?.toUpperCase();
  return com ? keepLooking().some((p) => p.path.toUpperCase() === `\\\\.\\${com}`) : pathThere(port);
}

/** Whether there's a port to open, without opening it. Cheap enough to ask every few seconds. */
export function pluggedIn(o: Pick<DeviceOptions, "port" | "midi">, fake: FakeSp404 | null): { serial: boolean; midi: boolean } {
  if (fake) return { serial: fake.plugged, midi: fake.plugged };
  return { serial: serialThere(o.port), midi: o.midi ? midiThere(o.midi) : !!findSp404Midi(true) };
}

export interface ProjectContext {
  project: number;
  settings: ProjectSettings;
  /** Index 0 = A1; empty string for unnamed pads. */
  padNames: string[];
  patterns: Array<{ slot: number; file: string; pattern: Pattern | null }>;
  /** Entries stock firmware isn't known to write (DOOM OS data?). */
  nonStock: string[];
}

/** Entries in a project's folder that stock firmware isn't known to write. */
export const nonStockData = Effect.fnUntraced(function* (client: Sp404Client, project1: number): Effect.fn.Return<string[], UnitError> {
  const base = yield* attempt(() => projectDir(project1));
  return (yield* client.stat(base)) ? unknownProjectEntries((yield* client.listDir(base)).map((e) => e.name)) : [];
});

/** A project's settings, pad names and patterns, as they are on the unit now. `maxPatterns` limits how many are parsed. */
export const loadProject = Effect.fnUntraced(function* (client: Sp404Client, project1: number, maxPatterns = 16): Effect.fn.Return<ProjectContext, UnitError> {
  const base = yield* attempt(() => projectDir(project1));
  const ctx: ProjectContext = { project: project1, settings: yield* client.projectSettings(project1), padNames: yield* readPadNames(client, project1), patterns: [], nonStock: yield* nonStockData(client, project1) };
  if (yield* client.stat(`${base}/PTN`)) {
    for (const e of yield* client.listDir(`${base}/PTN`)) {
      const slot = slotFromPatternFileName(e.name);
      if (slot === undefined) continue;
      const file = `${base}/PTN/${e.name}`;
      const wanted = ctx.patterns.filter((p) => p.pattern).length < maxPatterns;
      const pattern = wanted ? yield* client.readFile(file).pipe(Effect.flatMap((b) => attempt(() => parsePattern(b))), Effect.orElseSucceed(() => null)) : null;
      ctx.patterns.push({ slot, file, pattern });
    }
  }
  return ctx;
});
