/** The serial and MIDI ports, on named pipes: like the 404's, they can be opened again and have nothing to read for a while. */
import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPort } from "../src/device/port";
import { pause, until } from "./wait";

const dir = mkdtempSync(join(tmpdir(), "404-agent-port-"));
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
