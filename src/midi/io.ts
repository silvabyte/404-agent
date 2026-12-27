/**
 * MIDI ports without native dependencies: Linux ALSA rawmidi character devices
 * (/dev/snd/midiC<card>D<dev>). The unit's class-compliant USB MIDI shows up as one.
 */
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, writeSync, type ReadStream } from "node:fs";

export interface MidiPort {
  name: string;
  onMessage(cb: (bytes: Uint8Array) => void): void;
  send(bytes: Uint8Array): void;
  close(): Promise<void>;
}

export interface FoundMidi { path: string; card: number; name: string }

/** List rawmidi devices with their ALSA card names. */
export function listRawMidi(procCards = "/proc/asound/cards", devSnd = "/dev/snd"): FoundMidi[] {
  if (!existsSync(devSnd)) return [];
  const names = new Map<number, string>();
  if (existsSync(procCards)) {
    for (const line of readFileSync(procCards, "utf8").split("\n")) {
      const m = /^\s*(\d+)\s+\[([^\]]*)\]:\s*(.*)$/.exec(line);
      if (m) names.set(Number(m[1]), `${m[2]!.trim()} ${m[3]!.trim()}`);
    }
  }
  return readdirSync(devSnd)
    .map((f) => /^midiC(\d+)D(\d+)$/.exec(f))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ path: `${devSnd}/${m[0]}`, card: Number(m[1]), name: names.get(Number(m[1])) ?? "unknown" }));
}

/** The unit's port, or a DM-404 bridged through snd-virmidi, matched by card name. */
export function findSp404Midi(): FoundMidi | undefined {
  const all = listRawMidi();
  return all.find((d) => /SP-?404/i.test(d.name)) ?? all.find((d) => /DM-404/i.test(d.name));
}

export function openRawMidi(path: string, name = path): MidiPort {
  const fd = openSync(path, "r+");
  const listeners: Array<(b: Uint8Array) => void> = [];
  const stream: ReadStream = createReadStream("", { fd, autoClose: false, highWaterMark: 256 });
  stream.on("data", (c) => {
    const b = typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c);
    for (const l of listeners) l(b);
  });
  return {
    name,
    onMessage: (cb) => { listeners.push(cb); },
    send: (b) => { writeSync(fd, b); },
    close: async () => { stream.destroy(); try { closeSync(fd); } catch {} },
  };
}

/** What to do when opening the rawmidi device fails. */
export function midiOpenHint(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  if (code === "EACCES")
    return "no access to /dev/snd: log in on a local seat (systemd-logind grants it) or `sudo usermod -aG audio $USER`";
  if (code === "EBUSY")
    return "another program holds the raw MIDI port (a DAW using ALSA raw MIDI, amidi, a2jmidid?); close it, or point it at the ALSA sequencer port instead";
  return "check `amidi -l` lists the SP-404MKII";
}
