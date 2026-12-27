/**
 * Firmware identification. DOOM OS is a hash-pinned patch of stock 5.52 APP1; the hashes
 * below come from klangfeld-labs/doom-os checksums.txt.
 */
import { createHash } from "node:crypto";

export const KNOWN_APP1: Record<string, string> = {
  "4a3d67711e14dcc97d50249a4eee7dd6df0251a2f37757cbbe2556c233730d80": "stock 5.52",
  aaec78ada566ba8aa59602694984ca6fbb229baa1dbcaefac813430da49bbada: "DOOM OS 0.7.4 (build 651C)",
};

export function identifyApp1(bytes: Uint8Array): { sha256: string; name: string | null } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, name: KNOWN_APP1[sha256] ?? null };
}

/** Files a stock 5.52 project folder is known to contain (SparkyMK2 docs/re/02-files.md). */
const STOCK_PROJECT_ENTRIES = [/^PADCONF\.BIN$/i, /^SMPL$/i, /^PTN$/i, /^PICTURE$/i, /^DCOPTN\d{3}$/i];

/**
 * Entries in a project folder that stock firmware is not known to write. DOOM OS stores
 * instruments, EQ and p-locks with the project; where exactly is undocumented, so anything
 * unexpected is reported (and always preserved by snapshots), never interpreted.
 */
export function unknownProjectEntries(names: string[]): string[] {
  return names.filter((n) => !STOCK_PROJECT_ENTRIES.some((re) => re.test(n)));
}
