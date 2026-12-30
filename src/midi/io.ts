/**
 * MIDI ports. On Linux they're ALSA rawmidi character devices (/dev/snd/midiC<card>D<dev>), and the unit's
 * class-compliant USB MIDI shows up as one. On macOS and Windows they have names, and a helper opens them (usb.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { Data, Effect, type Scope } from "effect";
import { openPort } from "../device/port";
import { namesIn } from "../device/transport";
import { keepLooking, openHelped, pathThere, usbPorts, viaHelper } from "../device/usb";
import { messageOf } from "../errors";

export interface MidiPort {
  name: string;
  onMessage(cb: (bytes: Uint8Array) => void): void;
  /** Throws if the port is gone. */
  send(bytes: Uint8Array): void;
  /** Called if the port goes away on its own, or at once if it already has. */
  onLost?(cb: (why: string) => void): void;
  close(): Promise<void>;
}

/** `path` is what --midi takes. */
export interface FoundMidi { path: string; name: string }

/** The MIDI ports on this computer. `often` is for asking every few seconds. */
export function listMidi(often = false): FoundMidi[] {
  if (!viaHelper) return rawMidiPorts();
  return (often ? keepLooking() : usbPorts()).filter((p) => p.kind === "midi").map((p) => ({ path: p.path, name: p.path }));
}

/** List rawmidi devices with their ALSA card names. */
function rawMidiPorts(procCards = "/proc/asound/cards", devSnd = "/dev/snd"): FoundMidi[] {
  const names = new Map<number, string>();
  if (existsSync(procCards)) {
    for (const line of readFileSync(procCards, "utf8").split("\n")) {
      const m = /^\s*(\d+)\s+\[([^\]]*)\]:\s*(.*)$/.exec(line);
      if (m) names.set(Number(m[1]), `${m[2]!.trim()} ${m[3]!.trim()}`);
    }
  }
  return namesIn(devSnd)
    .map((f) => /^midiC(\d+)D(\d+)$/.exec(f))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ path: `${devSnd}/${m[0]}`, name: names.get(Number(m[1])) ?? "unknown" }));
}

/** The unit's port, or a DM-404 bridged through snd-virmidi, matched by name. */
export function findSp404Midi(often = false): FoundMidi | undefined {
  const all = listMidi(often);
  return all.find((d) => /SP-?404/i.test(d.name)) ?? all.find((d) => /DM-404/i.test(d.name));
}

/** Keeps the original error, so midiOpenHint can read its code. */
export class MidiOpenError extends Data.TaggedError("MidiOpenError")<{ readonly message: string; readonly cause: unknown }> {}

/** Open a raw MIDI device, and close it with the scope. */
export const openRawMidi = (path: string): Effect.Effect<MidiPort, MidiOpenError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => rawMidi(path), catch: (cause) => new MidiOpenError({ message: messageOf(cause), cause }) }),
    (port) => Effect.promise(() => port.close()),
  );

/** On macOS and Windows too, a path is a device or pipe that carries plain MIDI bytes. */
const isPath = (midi: string) => /^(\/|\\\\)/.test(midi);

async function rawMidi(path: string): Promise<MidiPort> {
  const port = viaHelper ? await openHelped(isPath(path) ? "serial" : "midi", path) : openPort(path);
  return { name: path, onMessage: port.onData, onLost: port.onLost, send: port.write, close: port.close };
}

/** Whether a port given with --midi is there. */
export const midiThere = (midi: string): boolean => (viaHelper && !isPath(midi) ? listMidi(true).some((m) => m.path === midi) : pathThere(midi));

/** How to see for yourself what MIDI ports there are. */
export const midiCheck = (platform: string = process.platform): string =>
  platform === "darwin" ? "Audio MIDI Setup (Window > Show MIDI Studio) shows the SP-404MKII" : platform === "win32" ? "Device Manager lists the SP-404MKII under Sound, video and game controllers" : "`amidi -l` lists the SP-404MKII";

/** What to do when opening the MIDI port fails. */
export function midiOpenHint(e: unknown, platform: string = process.platform): string {
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  if (platform !== "linux") return code === "EBUSY" ? "another program has the MIDI port open (a DAW, or Roland's app). Close it and retry" : `check that ${midiCheck(platform)}`;
  if (code === "EACCES")
    return "run `404-agent access` to let your user open it. You don't have to log out";
  if (code === "EBUSY")
    return "another program has the MIDI port open (a DAW, amidi, a2jmidid). Close it and retry";
  return `check that ${midiCheck(platform)}`;
}
