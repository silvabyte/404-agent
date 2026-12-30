/** History keys: how each piece of unit state is named in the history mirror. */
import { normalizeToolPath } from "../device/safety";
import { padLabel, parsePadLabel, projectDir } from "../formats/pads";

const pp = (project1: number) => `PROJECT_${String(project1).padStart(2, "0")}`;

/** A tool path (`ROLAND/...` or `SD:...`) -> history key. */
export function fileKey(toolPath: string): string {
  const p = normalizeToolPath(toolPath);
  return p.startsWith("SD:") ? `files/sd/${p.slice(3)}` : `files/dev/${p}`;
}

export const padKey = (project1: number, pad: number) => `pads/${pp(project1)}/${padLabel(pad)}.json`;
/** The DOOM OS instrument on a pad. */
export const instrumentKey = (project1: number, pad: number) => `instruments/${pp(project1)}/${padLabel(pad)}.json`;
export const projectKey = (project1: number) => `projects/${pp(project1)}.json`;
export const fxKey = (target: string) => `fx/${target}.json`;

export const smpPath = (project1: number, pad: number) => `${projectDir(project1)}/SMPL/BANK${Math.floor(pad / 16) + 1}-${String((pad % 16) + 1).padStart(2, "0")}.SMP`;

export type ParsedKey =
  | { kind: "file"; path: string; project: number | null; smpPad: number | null }
  | { kind: "pad" | "instrument"; project: number; pad: number }
  | { kind: "project"; project: number }
  | { kind: "fx"; target: string };

export function parseKey(key: string): ParsedKey {
  let m: RegExpExecArray | null;
  if (key.startsWith("files/dev/") || key.startsWith("files/sd/")) {
    const path = key.startsWith("files/sd/") ? `SD:${key.slice(9)}` : key.slice(10);
    const pm = /^ROLAND\/SP-404MKII\/PROJECT_(\d{2})\/(.*)$/.exec(path);
    const sm = pm && /^SMPL\/BANK(\d{1,2})-(\d{2})\.SMP$/i.exec(pm[2]!);
    return { kind: "file", path, project: pm ? Number(pm[1]) : null, smpPad: sm ? (Number(sm[1]) - 1) * 16 + Number(sm[2]) - 1 : null };
  }
  if ((m = /^(pad|instrument)s\/PROJECT_(\d{2})\/([A-J]\d{1,2})\.json$/.exec(key))) return { kind: m[1] as "pad" | "instrument", project: Number(m[2]), pad: parsePadLabel(m[3]!) };
  if ((m = /^projects\/PROJECT_(\d{2})\.json$/.exec(key))) return { kind: "project", project: Number(m[1]) };
  if ((m = /^fx\/([\w-]+)\.json$/.exec(key))) return { kind: "fx", target: m[1]! };
  throw new Error(`unknown history key ${key}`);
}
