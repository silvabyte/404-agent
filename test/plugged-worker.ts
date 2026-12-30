/** The far end of the cable in plugged.ts. */
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, openSync, readSync, rmSync, symlinkSync, writeSync } from "node:fs";
import type { Transport } from "../src/device/transport";
import { FakeSp404 } from "../src/device/fake";
import type { MidiPort } from "../src/midi/io";

export type Command =
  | { do: "plug" | "unplug" }
  | { do: "hit"; pad: number }
  | { do: "unplugAfter"; bytes: number }
  | { do: "mute"; on: boolean };
export interface Asked { command: Command; serial: string; midi: string }

declare const self: Worker;

const { symbols: c } = dlopen("libc.so.6", {
  posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
  grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
  unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
  // Not ptsname: its answer is shared by the whole process, so two units plugged in at once could get one terminal.
  ptsname_r: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
});

/** One pseudo-terminal: `path` is the computer's end. */
class Wire {
  private fd: number;
  private held: number;
  private out: Uint8Array[] = [];
  private timer: ReturnType<typeof setInterval>;

  constructor(private path: string, private onData: (b: Uint8Array) => void) {
    this.fd = c.posix_openpt(constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOCTTY);
    const name = new Uint8Array(64);
    if (this.fd < 0 || c.grantpt(this.fd) || c.unlockpt(this.fd) || c.ptsname_r(this.fd, name, name.length)) throw new Error("no pseudo-terminal");
    const end = new TextDecoder().decode(name.subarray(0, name.indexOf(0)));
    // Held open: with nobody at the other end, reading here fails.
    this.held = openSync(end, constants.O_RDWR | constants.O_NOCTTY);
    Bun.spawnSync(["stty", "-F", end, "raw", "-echo"]);
    rmSync(path, { force: true });
    symlinkSync(end, path);
    this.timer = setInterval(() => this.turn(), 1);
  }

  send(b: Uint8Array) { this.out.push(b); }

  private turn() {
    const buf = new Uint8Array(65536);
    try {
      for (let n; this.fd >= 0 && (n = readSync(this.fd, buf)) > 0; ) this.onData(buf.slice(0, n));
    } catch {}
    try {
      while (this.fd >= 0 && this.out.length) {
        const b = this.out[0]!, n = writeSync(this.fd, b);
        if (n < b.length) this.out[0] = b.subarray(n);
        else this.out.shift();
      }
    } catch {}
  }

  cut() {
    clearInterval(this.timer);
    rmSync(this.path, { force: true });
    closeSync(this.fd);
    closeSync(this.held);
    this.fd = -1;
  }
}

const unit = new FakeSp404();
let muted = false;
let wires: Wire[] = [];
let pull: { left: number; done: () => void } | null = null;

function plug(serialPath: string, midiPath: string) {
  unit.plug();
  const serial: Transport = unit.connect(), midi: MidiPort = unit.midiPort();
  const wire = new Wire(serialPath, (b) => {
    if (pull && (pull.left -= b.length) <= 0) { const { done } = pull; pull = null; unplug(); return done(); }
    if (!muted) serial.write(b);
  });
  const midiWire = new Wire(midiPath, (b) => midi.send(b));
  serial.onData((b) => wire.send(b));
  midi.onMessage((b) => midiWire.send(b));
  wires = [wire, midiWire];
}

function unplug() {
  for (const w of wires.splice(0)) w.cut();
  unit.unplug();
}

self.onmessage = (e: MessageEvent<Asked>) => {
  const { command, serial, midi } = e.data, done = () => self.postMessage("done");
  switch (command.do) {
    case "plug": plug(serial, midi); return done();
    case "unplug": unplug(); return done();
    case "hit": unit.hit(command.pad); return done();
    case "mute": muted = command.on; return done();
    case "unplugAfter": pull = { left: command.bytes, done }; return;
  }
};
