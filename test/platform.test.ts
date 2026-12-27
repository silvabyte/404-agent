import { describe, expect, test } from "bun:test";
import { serialOpenHint } from "../src/device/transport";
import { midiOpenHint } from "../src/midi/io";

const errno = (code: string) => Object.assign(new Error(`${code}: failed`), { code });

describe("Linux open-failure hints", () => {
  test("serial permission errors point at the Arch uucp group first", () => {
    const hint = serialOpenHint(errno("EACCES"));
    expect(hint).toContain("uucp");
    expect(hint.indexOf("uucp")).toBeLessThan(hint.indexOf("dialout"));
    expect(serialOpenHint(errno("EBUSY"))).toContain("Another program");
    expect(serialOpenHint(errno("EIO"))).toContain("doctor");
  });

  test("MIDI hints cover permissions and a port held by another program", () => {
    expect(midiOpenHint(errno("EACCES"))).toContain("audio");
    expect(midiOpenHint(errno("EBUSY"))).toContain("another program");
    expect(midiOpenHint(errno("ENOENT"))).toContain("amidi -l");
  });
});
