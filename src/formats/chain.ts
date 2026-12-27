/** `PTN/PATTERNCHAIN_nn.CHN`: pattern chains as XML. Slots count from 0 here (A1 = 0). */
export interface Chain { repeat: string; current: number; patterns: number[] }

export function parseChain(xml: string): Chain {
  const attr = (tag: string) => new RegExp(`<${tag}\\s+VALUE="([^"]*)"`).exec(xml)?.[1];
  const patterns = [...xml.matchAll(/<PTN\s+NUMBER="(\d+)"/g)].map((m) => Number(m[1]));
  return { repeat: attr("REPEAT") ?? "Off", current: Number(attr("CURRENT") ?? -1), patterns };
}

export function buildChain(c: Chain): string {
  const lines = ['<?xml version="1.0"?>', "<ROLAND_SP404MKII_PATTERN_CHAIN>", `\t<REPEAT VALUE="${c.repeat}"/>`, `\t<CURRENT VALUE="${c.patterns.length ? c.current : -1}"/>`];
  for (const p of c.patterns) lines.push(`\t<PTN NUMBER="${p}"/>`);
  lines.push("</ROLAND_SP404MKII_PATTERN_CHAIN>");
  return lines.join("\n") + "\n";
}
