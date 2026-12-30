import { describe, expect, test } from "bun:test";
import { serialOpenHint } from "../src/device/transport";
import { midiOpenHint } from "../src/midi/io";

const errno = (code: string) => Object.assign(new Error(`${code}: failed`), { code });

describe("Linux open-failure hints", () => {
  test("permission errors point at the command that fixes them at once, never at a group and a new login", () => {
    for (const hint of [serialOpenHint(errno("EACCES")), midiOpenHint(errno("EACCES"))]) {
      expect(hint).toContain("404-agent access");
      expect(hint).not.toMatch(/usermod|uucp|dialout|log in again|reboot/);
    }
    expect(serialOpenHint(errno("EBUSY"))).toContain("Another program");
    expect(serialOpenHint(errno("EIO"))).toContain("doctor");
  });

  test("MIDI hints cover a port held by another program", () => {
    expect(midiOpenHint(errno("EBUSY"))).toContain("another program");
    expect(midiOpenHint(errno("ENOENT"))).toContain("amidi -l");
  });
});
