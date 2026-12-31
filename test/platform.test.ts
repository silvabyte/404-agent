import { describe, expect, test } from "bun:test";
import { serialOpenHint } from "../src/device/transport";
import { midiOpenHint } from "../src/midi/io";

const errno = (code: string) => Object.assign(new Error(`${code}: failed`), { code });

describe("what to do when a port won't open", () => {
  test("Linux: permission errors point at the command that fixes them at once, never at a group and a new login", () => {
    for (const hint of [serialOpenHint(errno("EACCES"), "linux"), midiOpenHint(errno("EACCES"), "linux")]) {
      expect(hint).toContain("404-agent access");
      expect(hint).not.toMatch(/usermod|uucp|dialout|log in again|reboot/);
    }
    expect(midiOpenHint(errno("ENOENT"), "linux")).toContain("amidi -l");
  });

  test.each(["linux", "darwin", "win32"])("%s: another program has it, or it's not there", (platform) => {
    expect(serialOpenHint(errno("EBUSY"), platform)).toContain("Another program");
    expect(midiOpenHint(errno("EBUSY"), platform)).toContain("another program");
    expect(serialOpenHint(errno("EIO"), platform)).toContain("doctor");
  });

  test.each(["darwin", "win32"])("%s: nothing that only Linux has", (platform) => {
    for (const code of ["EACCES", "EBUSY", "ENOENT"]) expect(serialOpenHint(errno(code), platform) + midiOpenHint(errno(code), platform)).not.toMatch(/404-agent access|ModemManager|amidi/);
  });
});
