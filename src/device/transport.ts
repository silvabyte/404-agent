import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Data, Effect, type Scope } from "effect";
import { messageOf } from "../errors";
import { openPort } from "./port";
import { keepLooking, openHelped, usbPorts, viaHelper } from "./usb";

/** A byte pipe to the unit (or a simulated one). */
export interface Transport {
  /** Throws if the pipe is broken. */
  write(bytes: Uint8Array): void;
  onData(cb: (bytes: Uint8Array) => void): void;
  /** Called if the pipe breaks on its own (the cable came out, or the unit was turned off), or at once if it already has. */
  onLost?(cb: (why: string) => void): void;
  close(): Promise<void>;
}

export const ROLAND_VID = "0582";
export const SERIAL_PID = "02e7";
export const AUDIO_MIDI_PID = "0281";

/**
 * Open a serial port, and close it with the scope. Raw at 921600 8N1, with DTR up. On Linux it's a file, set up with
 * stty; the kernel raises DTR on open. Elsewhere a helper opens it (usb.ts).
 */
export const openSerial = (path: string): Effect.Effect<Transport, SerialOpenError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: async () => (viaHelper ? openHelped("serial", path.replace(/^COM\d+$/i, "\\\\.\\$&")) : serialPort(path)), catch: (cause) => new SerialOpenError({ message: messageOf(cause), cause }) }),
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
  return openPort(path);
}

/** What's in a folder of devices. They come and go, and the folder with them. */
export function namesIn(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

export interface FoundSerial { path: string; product: string }

/**
 * Find the unit's CDC serial port (VID 0582, PID 02E7). Also lists DM-404 via USB/IP, which reports the same IDs.
 * `often` is for asking every few seconds.
 */
export function findSerialPorts(often = false): FoundSerial[] {
  if (!viaHelper) return sysfsPorts();
  return (often ? keepLooking() : usbPorts()).filter((p) => p.kind === "serial" && isUnit(p.ids, p.product)).map((p) => ({ path: p.path, product: p.product }));
}

const isUnit = (ids: string, product: string) => ids === `${ROLAND_VID}:${SERIAL_PID}` || /SP-404/i.test(product);

function sysfsPorts(sysTty = "/sys/class/tty"): FoundSerial[] {
  const out: FoundSerial[] = [];
  for (const name of namesIn(sysTty)) {
    if (!/^ttyACM\d+$/.test(name)) continue;
    try {
      // .../ttyACM0/device -> interface dir; the USB device dir is its parent.
      let dir = realpathSync(join(sysTty, name, "device"));
      for (let i = 0; i < 3 && !existsSync(join(dir, "idVendor")); i++) dir = join(dir, "..");
      const vid = readFileSync(join(dir, "idVendor"), "utf8").trim().toLowerCase();
      const pid = readFileSync(join(dir, "idProduct"), "utf8").trim().toLowerCase();
      const product = existsSync(join(dir, "product")) ? readFileSync(join(dir, "product"), "utf8").trim() : "";
      if (isUnit(`${vid}:${pid}`, product)) out.push({ path: `/dev/${name}`, product });
    } catch {
      // not a USB tty, or permissions; skip
    }
  }
  return out;
}

/** What to do when opening the serial port fails. */
export function serialOpenHint(e: unknown, platform: string = process.platform): string {
  const code = (e as NodeJS.ErrnoException)?.code ?? "";
  const msg = String((e as Error)?.message ?? "");
  if (platform !== "linux")
    return code === "EBUSY" ? "Another program has the port open, like Roland's SP-404MKII app. Close it and retry." : "Plug USB-C straight in (no hub) and run `404-agent doctor`.";
  if (code === "EACCES" || /permission denied/i.test(msg))
    return "Run `404-agent access` to let your user open it. It asks for your password once, and you don't have to log out.";
  if (code === "EBUSY" || /busy/i.test(msg))
    return "Another program has the port open. Close it (or stop ModemManager) and retry.";
  return "Plug USB-C straight in (no hub) and run `404-agent doctor`.";
}
