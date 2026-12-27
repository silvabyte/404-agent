/**
 * Write guard. 404-agent never touches firmware: those paths are refused unconditionally.
 * Every other write is opt-in (the client must be opened with allowWrites) and limited to an
 * allowlist of normal project and import files.
 */
import { CARD_PREFIX, DEVICE_ROOT } from "../protocol/fileapi";

export type FirmwareMode = "stock" | "doomos" | "unknown";

export class WriteRefused extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "WriteRefused";
  }
}

/** Never written, whatever the flags. Includes the names that make the loader flash "WHOLE" images. */
const FORBIDDEN = [
  /SP404MKII_APP/i, // APP0/APP1 and their W/U variants: firmware updates
  /MIRXRT1060/i, // factory/eval image name
  /(^|\/)QSPI\.bin$/i,
  /(^|\/)_rec\.bin$/i,
  /(^|\/)_norm\.bin$/i,
  /(^|\/)FCTRY(\/|$)/i,
  /^SD:.*\.(bin|upd|hex|elf|srec)$/i, // no firmware-looking file anywhere on the card
];

const PROJECT = String.raw`ROLAND/SP-404MKII/PROJECT_(0[1-9]|1[0-6])`;
const ALLOWED: Array<{ re: RegExp; what: string; pattern?: boolean; maxBytes: number }> = [
  { re: new RegExp(`^${PROJECT}/PTN/PTN\\d{5}\\.BIN$`), what: "pattern", pattern: true, maxBytes: 1 << 20 },
  { re: new RegExp(`^${PROJECT}/PTN/PATTERNCHAIN_\\d{2}\\.CHN$`), what: "pattern chain", pattern: true, maxBytes: 64 << 10 },
  { re: /^SD:IMPORT\/[^/\\]{1,64}\.(wav|aif|aiff|flac|mp3)$/i, what: "import audio", maxBytes: 512 << 20 },
];

/** Normalise to the tool's path form: `ROLAND/...` for device storage, `SD:...` for the card. */
export function normalizeToolPath(path: string): string {
  let p = path.replace(/\\/g, "/");
  if (p.startsWith(DEVICE_ROOT)) p = p.slice(DEVICE_ROOT.length);
  if (p.startsWith(CARD_PREFIX)) return CARD_PREFIX + p.slice(CARD_PREFIX.length).replace(/^\/+/, "");
  p = p.replace(/^\/+/, "");
  if (p.split("/").some((s) => s === ".." || s === ".")) throw new WriteRefused(`refusing relative path segments in "${path}"`);
  return p;
}

export interface WritePolicy {
  allowWrites: boolean;
  firmware: FirmwareMode;
  /** Allow pattern writes while the unit runs DOOM OS (off by default). */
  allowDoomosPatternWrites?: boolean;
}

/** Throws WriteRefused unless the write is allowed. Also used for unlink/rename targets. */
export function assertWritable(path: string, size: number, policy: WritePolicy): void {
  const p = normalizeToolPath(path);
  if (FORBIDDEN.some((re) => re.test(p))) throw new WriteRefused(`never writing firmware-area or firmware-named file "${p}"`);
  if (!policy.allowWrites) throw new WriteRefused(`device writes are off: the human has to start 404-agent with --allow-writes to write "${p}"`);
  const rule = ALLOWED.find((r) => r.re.test(p));
  if (!rule) throw new WriteRefused(`"${p}" is not a normal project/sample file 404-agent writes (patterns, chains, SD:IMPORT audio)`);
  if (size > rule.maxBytes) throw new WriteRefused(`${rule.what} of ${size} bytes is over the ${rule.maxBytes}-byte limit`);
  if (rule.pattern && policy.firmware === "doomos" && !policy.allowDoomosPatternWrites) {
    throw new WriteRefused(
      `not writing ${rule.what} "${p}" under DOOM OS: DOOM OS keeps its own track/p-lock data per pattern and overwriting stock pattern files behind it is untested. ` +
        `Audition over MIDI or export a .mid instead, or pass --doomos-pattern-writes to accept the risk.`,
    );
  }
  if (rule.pattern && policy.firmware === "unknown") {
    throw new WriteRefused(`firmware is unknown; pass --firmware stock (or doomos) before writing ${rule.what} files`);
  }
}
