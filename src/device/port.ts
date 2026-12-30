/**
 * A device file (serial or MIDI), open for reading and writing.
 *
 * It's opened non-blocking and read as a Bun stream, which waits with epoll. A plain read that waits outlives close():
 * it keeps the device busy, and swallows the first reply meant for whoever opens it next.
 */
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { messageOf } from "../errors";

export interface Port {
  /** Throws if the device is gone, or the port was closed. */
  write(bytes: Uint8Array): void;
  onData(cb: (bytes: Uint8Array) => void): void;
  /** Called once if the device goes away on its own, or at once if it already has. */
  onLost(cb: (why: string) => void): void;
  /** Done once the device is free for someone else. */
  close(): Promise<void>;
}

/** How long to wait for a device that isn't taking data. */
const WRITE_MS = 4000;

export function openPort(path: string): Port {
  // Non-blocking also means a port that another program has says so (EBUSY), instead of waiting for it.
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOCTTY);
  const listeners: Array<(b: Uint8Array) => void> = [];
  let onLost: ((why: string) => void) | undefined;
  /** Why the device went away. It can go before anyone listens for it. */
  let lost: string | undefined;
  let open = true;
  const lose = (why: string) => {
    if (!open || lost !== undefined) return;
    lost = why;
    onLost?.(why);
  };
  // Has its own copy of `fd`, which cancel() closes.
  const reader = Bun.file(fd).stream().getReader();
  const read = async (): Promise<string> => {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !open) return "the port closed";
      const bytes = new Uint8Array(value);
      for (const l of listeners) l(bytes);
    }
  };
  void read().catch(messageOf).then(lose);
  return {
    write: (bytes) => {
      const end = Date.now() + WRITE_MS;
      for (let off = 0; off < bytes.length; ) {
        // By now the number may belong to another file.
        if (!open) throw new Error("the port is closed");
        try {
          off += writeSync(fd, bytes, off, bytes.length - off);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EAGAIN" || Date.now() > end) {
            lose(messageOf(e));
            throw e;
          }
          Bun.sleepSync(1);
        }
      }
    },
    onData: (cb) => { listeners.push(cb); },
    onLost: (cb) => { onLost = cb; if (lost !== undefined) cb(lost); },
    close: async () => {
      if (!open) return;
      open = false;
      await reader.cancel().catch(() => {});
      try { closeSync(fd); } catch {}
    },
  };
}
