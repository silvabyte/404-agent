/**
 * The one hard rule: 404-agent never writes, deletes or renames firmware or bootloader
 * files. Those are a brick risk, not production. Everything else on the unit is fair game
 * for the connected agent, and every change goes through the history (git + undo/redo)
 * instead of a permission switch.
 */
import { Effect } from "effect";
import { attempt, WriteRefused, type Problem } from "../errors";
import { CARD_PREFIX, DEVICE_ROOT } from "../protocol/fileapi";

export type FirmwareMode = "stock" | "doomos" | "unknown";

/** Never written, never deleted. Includes the names that make the loader flash "WHOLE" images. */
const FORBIDDEN = [
  /SP404MKII_APP/i, // APP0/APP1 and their W/U variants: firmware updates
  /MIRXRT1060/i, // factory/eval image name
  /(^|[/:])QSPI\.bin$/i,
  /(^|[/:])_rec\.bin$/i,
  /(^|[/:])_norm\.bin$/i,
  /(^|[/:])FCTRY(\/|$)/i,
  /^SD:[^/]*\.(bin|upd|hex|elf|srec|svd)$/i, // nothing firmware-shaped in the card's root, where the loader looks
  /^SD:.*\.(upd|hex|elf|srec|svd)$/i,
];

/** Normalise to the tool's path form: `ROLAND/...` for device storage, `SD:...` for the card. */
export function normalizeToolPath(path: string): string {
  let p = path.replace(/\\/g, "/");
  if (p.startsWith(DEVICE_ROOT)) p = p.slice(DEVICE_ROOT.length);
  if (p.startsWith(CARD_PREFIX)) p = CARD_PREFIX + p.slice(CARD_PREFIX.length).replace(/^\/+/, "");
  else p = p.replace(/^\/+/, "");
  const rest = p.startsWith(CARD_PREFIX) ? p.slice(CARD_PREFIX.length) : p;
  if (rest.split("/").some((s) => s === ".." || s === ".")) throw new WriteRefused({ message: `"${path}" has . or .. in it. Use a full path.` });
  return p;
}

/** The name FAT gives a file: it drops dots and spaces from the end of each part, so "QSPI.bin." is QSPI.bin. */
const asStored = (p: string) => p.split("/").map((s) => s.replace(/[. ]+$/, "")).join("/");

export function isFirmwarePath(path: string): boolean {
  const p = normalizeToolPath(path);
  return FORBIDDEN.some((re) => re.test(p) || re.test(asStored(p)));
}

/** Fails with WriteRefused for firmware/bootloader paths. Run before every write, delete and rename. */
export const assertWritable = (path: string): Effect.Effect<void, Problem | WriteRefused> =>
  attempt(() => {
    const p = normalizeToolPath(path);
    if (isFirmwarePath(p)) throw new WriteRefused({ message: `"${p}" is a firmware or bootloader file. 404-agent never writes or deletes those.` });
  });
