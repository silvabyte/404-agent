import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, realpathSync, writeSync, type ReadStream } from "node:fs";
import { join } from "node:path";

/** A byte pipe to the unit (or a fake/emulated one). */
export interface Transport {
  write(bytes: Uint8Array): void;
  onData(cb: (bytes: Uint8Array) => void): void;
  close(): Promise<void>;
}

export const ROLAND_VID = "0582";
export const SERIAL_PID = "02e7";
export const AUDIO_MIDI_PID = "0281";

/**
 * Linux CDC-ACM serial port. Configured raw at 921600 8N1 with stty; DTR/RTS are raised by
 * the kernel on open. Zero native dependencies.
 */
export class SerialTransport implements Transport {
  private fd: number;
  private stream: ReadStream;
  private listeners: Array<(b: Uint8Array) => void> = [];

  private constructor(readonly path: string) {
    const r = spawnSync("stty", ["-F", path, "921600", "raw", "-echo", "cs8", "-cstopb", "-parenb", "-crtscts", "hupcl"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`stty failed on ${path}: ${r.stderr || r.error?.message}`);
    this.fd = openSync(path, "r+");
    this.stream = createReadStream("", { fd: this.fd, highWaterMark: 64 * 1024, autoClose: false });
    this.stream.on("data", (chunk) => {
      const b = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
      for (const l of this.listeners) l(b);
    });
  }

  /** Opens the port and waits the ~350 ms the official app waits before its first message. */
  static async open(path: string): Promise<SerialTransport> {
    const t = new SerialTransport(path);
    await Bun.sleep(350);
    return t;
  }

  write(bytes: Uint8Array): void {
    let off = 0;
    while (off < bytes.length) off += writeSync(this.fd, bytes, off, bytes.length - off);
  }

  onData(cb: (b: Uint8Array) => void): void {
    this.listeners.push(cb);
  }

  async close(): Promise<void> {
    this.stream.destroy();
    try { closeSync(this.fd); } catch {}
  }
}

export interface FoundSerial { path: string; product: string }

/** Find the unit's CDC serial port via sysfs (VID 0582, PID 02E7). Also lists DM-404 via USB/IP, which reports the same IDs. */
export function findSerialPorts(sysTty = "/sys/class/tty"): FoundSerial[] {
  if (!existsSync(sysTty)) return [];
  const out: FoundSerial[] = [];
  for (const name of readdirSync(sysTty)) {
    if (!/^ttyACM\d+$/.test(name)) continue;
    try {
      // .../ttyACM0/device -> interface dir; the USB device dir is its parent.
      let dir = realpathSync(join(sysTty, name, "device"));
      for (let i = 0; i < 3 && !existsSync(join(dir, "idVendor")); i++) dir = join(dir, "..");
      const vid = readFileSync(join(dir, "idVendor"), "utf8").trim().toLowerCase();
      const pid = readFileSync(join(dir, "idProduct"), "utf8").trim().toLowerCase();
      const product = existsSync(join(dir, "product")) ? readFileSync(join(dir, "product"), "utf8").trim() : "";
      if ((vid === ROLAND_VID && pid === SERIAL_PID) || /SP-404/i.test(product)) out.push({ path: `/dev/${name}`, product });
    } catch {
      // not a USB tty, or permissions; skip
    }
  }
  return out;
}

/** What to do when opening the serial port fails, phrased for Arch first (uucp), Debian/Ubuntu second (dialout). */
export function serialOpenHint(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  const msg = String((e as Error)?.message ?? "");
  if (code === "EACCES" || /permission denied/i.test(msg))
    return "Your user can't open the port: run `sudo usermod -aG uucp $USER` (Arch; `dialout` on Debian/Ubuntu) and log in again, or install the udev rule from the README.";
  if (code === "EBUSY" || /busy/i.test(msg))
    return "Another program has the port open (the Roland app in a VM, a serial monitor, ModemManager?). Close it and retry.";
  return "Check the cable (USB-C straight in, no hub) and run `404-agent doctor` (see README > Arch Linux setup).";
}
