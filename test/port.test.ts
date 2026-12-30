/** Linux opens the ports as files (usb.test.ts has the others). The serial and MIDI ports, on named pipes: like the 404's, they can be opened again and have nothing to read for a while. */
import { expect, test as anywhere } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPort } from "../src/device/port";
import { pause, until } from "./wait";

const dir = mkdtempSync(join(tmpdir(), "404-agent-port-"));
const test = anywhere.skipIf(process.platform !== "linux");
let n = 0;
function pipe(): string {
  const path = join(dir, `pipe-${++n}`);
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  return path;
}
function listen(path: string) {
  const port = openPort(path), got: number[] = [];
  port.onData((b) => got.push(...b));
  return { port, got };
}

test("a port that was closed doesn't take the first reply from whoever opens it next", async () => {
  const path = pipe();
  const first = listen(path);
  await pause(50);
  await first.port.close();
  const next = listen(path);
  next.port.write(Uint8Array.of(1, 2, 3));
  await until(() => next.got.length >= 3, () => "the reply");
  await next.port.close();
  expect(next.got).toEqual([1, 2, 3]);
  expect(first.got).toEqual([]);
});

test("a late write to a closed port can't land in another file", async () => {
  const { port } = listen(pipe()), other = join(dir, "other");
  await port.close();
  writeFileSync(other, "");
  // Gets the number the port had.
  const fd = openSync(other, "r+");
  expect(() => port.write(Uint8Array.of(0x80, 36, 0))).toThrow("closed");
  closeSync(fd);
  expect(readFileSync(other).length).toBe(0);
});

test("a closed port is closed once: files opened after it stay open", async () => {
  // Closing a number twice shuts whatever file got it in between, or ends the program with EBADF.
  for (let i = 0; i < 10; i++) {
    const { port } = listen(pipe());
    if (i % 2) await pause(5);
    await port.close();
    await port.close();
    const files = Array.from({ length: 8 }, (_, j) => openSync(join(dir, `after-${i}-${j}`), "w"));
    await pause(20);
    for (const fd of files) { writeFileSync(fd, "still open"); closeSync(fd); }
  }
});
