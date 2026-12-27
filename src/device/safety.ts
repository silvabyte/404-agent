/**
 * The one hard rule: 404-agent never writes, deletes or renames firmware or bootloader
 * files. Those are a brick risk, not production. Everything else on the unit is fair game
 * for the connected agent, and every change goes through the history (git + undo/redo)
 * instead of a permission switch.
 */
import { CARD_PREFIX, DEVICE_ROOT } from "../protocol/fileapi";

export type FirmwareMode = "stock" | "doomos" | "unknown";

export class WriteRefused extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "WriteRefused";
  }
}

/** Never written, never deleted. Includes the names that make the loader flash "WHOLE" images. */
const FORBIDDEN = [
  /SP404MKII_APP/i, // APP0/APP1 and their W/U variants: firmware updates
  /MIRXRT1060/i, // factory/eval image name
  /(^|\/)QSPI\.bin$/i,
  /(^|\/)_rec\.bin$/i,
  /(^|\/)_norm\.bin$/i,
  /(^|\/)FCTRY(\/|$)/i,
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
  if (rest.split("/").some((s) => s === ".." || s === ".")) throw new WriteRefused(`refusing relative path segments in "${path}"`);
  return p;
}

export function isFirmwarePath(path: string): boolean {
  const p = normalizeToolPath(path);
  return FORBIDDEN.some((re) => re.test(p));
}

/** Throws WriteRefused for firmware/bootloader paths. Used for writes, deletes and renames. */
export function assertWritable(path: string): void {
  const p = normalizeToolPath(path);
  if (FORBIDDEN.some((re) => re.test(p))) throw new WriteRefused(`never writing or deleting firmware/bootloader files ("${p}"): that is a brick risk, not production`);
}
