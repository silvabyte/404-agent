/**
 * Letting this user open the 404. Linux gives its ports to root and a group (uucp, dialout, audio), and joining a group
 * only counts from the next login on. Even then, a login that's still open keeps the old groups for background services.
 *
 * So nobody joins a group. A udev rule hands the ports to the user themselves. That counts at once, for programs that are
 * already running, over SSH, and each time the 404 is plugged in. Putting the rule there takes root, once.
 */
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { findSp404Midi } from "../midi/io";
import { AUDIO_MIDI_PID, findSerialPorts, ROLAND_VID, SERIAL_PID } from "./transport";

export const RULES_FILE = "/etc/udev/rules.d/70-sp404mkii.rules";

/** `uaccess` lets in whoever is sitting at the computer. The chown (OWNER= is only for system users) covers this user everywhere else, like SSH. */
export function udevRules(uid: number): string {
  const allow = `TAG+="uaccess", RUN+="/bin/chown ${uid} $devnode"`;
  return `# Made by 404-agent: lets user ${uid} open the SP-404MKII. No group to join, no logging out. Delete this file to undo it.
ACTION=="remove", GOTO="sp404_end"
# ModemManager takes any new serial port for a modem, and talks to it.
SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="${ROLAND_VID}", ATTR{idProduct}=="${SERIAL_PID}", ENV{ID_MM_DEVICE_IGNORE}="1"
SUBSYSTEM=="tty", ATTRS{idVendor}=="${ROLAND_VID}", ATTRS{idProduct}=="${SERIAL_PID}", ENV{ID_MM_PORT_IGNORE}="1", SYMLINK+="sp404", ${allow}
SUBSYSTEM=="sound", KERNEL=="midiC*", ATTRS{idVendor}=="${ROLAND_VID}", ATTRS{idProduct}=="${SERIAL_PID}|${AUDIO_MIDI_PID}", ${allow}
LABEL="sp404_end"
`;
}

/** What root runs: put the rules in place, and apply them to a 404 that's plugged in already. */
export function accessScript(uid: number, ports: string[], file = RULES_FILE): string {
  return `set -e
umask 022
cat > '${file}' <<'RULES'
${udevRules(uid)}RULES
udevadm control --reload
${ports.length ? `udevadm trigger --action=change --settle ${ports.join(" ")}\n` : ""}`;
}

/** The ports of a 404 that's plugged in. */
export const unitPorts = (): string[] => [...findSerialPorts().map((p) => p.path), ...[findSp404Midi()?.path ?? []].flat()];

const opens = (path: string) => { try { accessSync(path, constants.R_OK | constants.W_OK); return true; } catch { return false; } };

/** For someone else (sudo runs this as root, who can open anything): the rule makes the ports theirs. */
const owns = (uid: number) => (path: string) => { try { const st = statSync(path); return st.uid === uid && (st.mode & 0o600) === 0o600; } catch { return false; } };

/** Can this user open the 404? With none plugged in: will they, once it is? */
export function hasAccess(uid: number, ports = unitPorts(), file = RULES_FILE, me = process.getuid?.()): boolean {
  if (uid === 0) return true;
  if (ports.length) return ports.every(me === uid ? opens : owns(uid));
  try { return readFileSync(file, "utf8") === udevRules(uid); } catch { return false; }
}
