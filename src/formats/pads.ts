/** Pad naming. Pad index = bank * 16 + (pad - 1), A1 = 0, J16 = 159. */
export const BANKS = "ABCDEFGHIJ";

export function padLabel(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 159) throw new RangeError(`bad pad index ${index}`);
  return `${BANKS[Math.floor(index / 16)]}${(index % 16) + 1}`;
}

export function parsePadLabel(label: string): number {
  const m = /^([A-Ja-j])\s*-?\s*(\d{1,2})$/.exec(label.trim());
  if (!m) throw new Error(`bad pad label "${label}" (expected e.g. A1 or J16)`);
  const bank = BANKS.indexOf(m[1]!.toUpperCase());
  const pad = Number(m[2]);
  if (pad < 1 || pad > 16) throw new Error(`bad pad number in "${label}"`);
  return bank * 16 + pad - 1;
}

/**
 * A name in the letters the unit has: plain ASCII. Accents come off (CAFÉ is CAFE) and anything else is a _. Sent as it
 * was, a name's é would be two bytes that read back as two other letters.
 */
export const unitName = (name: string) => name.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^\x20-\x7e]/gu, "_");

/** Pattern slots use the same A1..J16 addressing. PTN file number = slot + 1. */
export const patternFileName = (slot: number) => `PTN${String(slot + 1).padStart(5, "0")}.BIN`;

export function slotFromPatternFileName(name: string): number | undefined {
  const m = /^PTN(\d{5})\.BIN$/i.exec(name);
  if (!m) return undefined;
  const n = Number(m[1]) - 1;
  return n >= 0 && n < 160 ? n : undefined;
}

export const projectDir = (project1: number) => {
  if (!Number.isInteger(project1) || project1 < 1 || project1 > 16) throw new RangeError(`project must be 1-16, got ${project1}`);
  return `ROLAND/SP-404MKII/PROJECT_${String(project1).padStart(2, "0")}`;
};
