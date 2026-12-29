import { spawnSync } from "node:child_process";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Data, Effect, type Scope } from "effect";
import { messageOf } from "../errors";

/** A byte pipe to the unit (or a simulated one). */
export interface Transport {
  /** Throws if the pipe is broken. */
  write(bytes: Uint8Array): void;
  onData(cb: (bytes: Uint8Array) => void): void;
  /** Called if the pipe breaks on its own: the cable came out, or the unit was turned off. */
  onLost?(cb: (why: string) => void): void;
  close(): Promise<void>;
}

export const ROLAND_VID = "0582";
export const SERIAL_PID = "02e7";
export const AUDIO_MIDI_PID = "0281";

/**
 * Open a Linux CDC-ACM serial port, and close it with the scope. Configured raw at 921600 8N1 with stty; DTR/RTS are
 * raised by the kernel on open. Zero native dependencies.
 */
export const openSerial = (path: string): Effect.Effect<Transport, SerialOpenError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({ try: () => serialPort(path), catch: (cause) => new SerialOpenError({ message: messageOf(cause), cause }) }),
    (t) => Effect.promise(() => t.close()),
  ).pipe(
    // The official app waits this long before its first message.
    Effect.tap(() => Effect.sleep(350)),
  );

/** Keeps the original error, so serialOpenHint can read its code. */
export class SerialOpenError extends Data.TaggedError("SerialOpenError")<{ readonly message: string; readonly cause: unknown }> {}

function serialPort(path: string): Transport {
  const r = spawnSync("stty", ["-F", path, "921600", "raw", "-echo", "cs8", "-cstopb", "-parenb", "-crtscts", "hupcl"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`stty failed on ${path}: ${r.stderr || r.error?.message}`);
  const fd = openSync(path, "r+");
  const stream = createReadStream("", { fd, highWaterMark: 64 * 1024, autoClose: false });
  const listeners: Array<(b: Uint8Array) => void> = [];
  let lost: ((why: string) => void) | undefined;
  stream.on("data", (chunk) => {
    const b = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
    for (const l of listeners) l(b);
  });
  stream.on("error", (e) => lost?.(e.message));
  stream.on("end", () => lost?.("the port closed"));
  return {
    write: (bytes) => {
      let off = 0;
      while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    },
    onData: (cb) => { listeners.push(cb); },
    onLost: (cb) => { lost = cb; },
    close: async () => {
      lost = undefined;
      stream.destroy();
      try { closeSync(fd); } catch {}
    },
  };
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
    return "Run `sudo usermod -aG uucp $USER` (`dialout` on Debian/Ubuntu), then log in again.";
  if (code === "EBUSY" || /busy/i.test(msg))
    return "Another program has the port open. Close it (or stop ModemManager) and retry.";
  return "Plug USB-C straight in (no hub) and run `404-agent doctor`.";
}
