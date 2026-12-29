/**
 * "Git for projects": pull a project off the unit (read-only) into a local git repo, with
 * text renderings next to the raw files so `git diff` shows pattern changes as step grids.
 * Files we don't recognise (e.g. DOOM OS's per-project data) are kept byte for byte.
 */
import { hasGitName } from "../history/history";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Sp404Client } from "../device/client";
import { unknownProjectEntries } from "../device/firmware";
import { parseChain } from "../formats/chain";
import { renderGrid } from "../formats/grid";
import { padLabel, projectDir, slotFromPatternFileName } from "../formats/pads";
import { parsePadconf, type ProjectConf } from "../formats/padconf";
import { info, notes, parsePattern } from "../formats/pattern";
import { parseSmpHeader } from "../formats/smp";

export interface SnapshotResult { dir: string; files: number; unknown: string[]; commit: string | null; conf: ProjectConf | null }

async function walk(client: Sp404Client, path: string, out: Array<{ path: string; isDir: boolean }>) {
  for (const e of await client.listDir(path)) {
    const p = `${path}/${e.name}`;
    out.push({ path: p, isDir: e.isDir });
    if (e.isDir) await walk(client, p, out);
  }
}

export async function snapshotProject(client: Sp404Client, project1: number, store: string, opts: { withSamples?: boolean; message?: string; log?: (s: string) => void } = {}): Promise<SnapshotResult> {
  const log = opts.log ?? (() => {});
  const remote = projectDir(project1);
  const name = `PROJECT_${String(project1).padStart(2, "0")}`;
  const root = join(store, name);
  const raw = join(root, "raw");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(raw, { recursive: true });

  const top = await client.listDir(remote);
  const unknown = unknownProjectEntries(top.map((e) => e.name));
  const entries: Array<{ path: string; isDir: boolean }> = [];
  await walk(client, remote, entries);
  const samples: string[] = [];
  let files = 0;
  for (const e of entries) {
    if (e.isDir) continue;
    const rel = e.path.slice(remote.length + 1);
    if (/^SMPL\/.*\.SMP$/i.test(rel) && !opts.withSamples) {
      samples.push(rel);
      continue;
    }
    if (hasGitName(rel)) {
      log(`  skip ${rel}`);
      continue;
    }
    log(`  pull ${rel}`);
    const data = await client.readFile(e.path, 256 << 20);
    mkdirSync(dirname(join(raw, rel)), { recursive: true });
    writeFileSync(join(raw, rel), data);
    files++;
  }
  const conf = existsSync(join(raw, "PADCONF.BIN")) ? parsePadconf(readFileSync(join(raw, "PADCONF.BIN"))) : null;
  writeFileSync(join(root, "README.md"), renderProject(name, root, conf, samples, unknown));
  writeFileSync(join(root, "samples.txt"), samples.sort().join("\n") + (samples.length ? "\n" : ""));
  const commit = gitCommit(store, opts.message ?? `${name}: snapshot ${new Date().toISOString()}`);
  return { dir: root, files, unknown, commit, conf };
}

export function renderProject(name: string, root: string, conf: ProjectConf | null, samples: string[], unknown: string[]): string {
  const raw = join(root, "raw");
  const lines = [`# ${name}${conf?.name ? `: ${conf.name}` : ""}`, ""];
  if (conf) {
    lines.push(`Tempo ${conf.tempo} BPM (tempo select: ${conf.tempoSelect}). PADCONF version ${conf.version}.`, "", "## Pads", "", "| Pad | Name |", "|---|---|");
    conf.padNames.forEach((n, i) => { if (n.trim()) lines.push(`| ${padLabel(i)} | ${n.trim()} |`); });
    lines.push("");
  }
  const ptnDir = join(raw, "PTN");
  if (existsSync(ptnDir)) {
    lines.push("## Patterns", "");
    const padNames = Object.fromEntries((conf?.padNames ?? []).map((n, i) => [i, n]));
    mkdirSync(join(root, "patterns"), { recursive: true });
    for (const f of readdirSync(ptnDir).sort()) {
      const slot = slotFromPatternFileName(f);
      if (slot !== undefined) {
        try {
          const p = parsePattern(readFileSync(join(ptnDir, f)));
          const grid = renderGrid(p, padNames);
          writeFileSync(join(root, "patterns", `${padLabel(slot)}.txt`), grid);
          lines.push(`### ${padLabel(slot)} (${info(p).bars} bars, ${notes(p).length} notes)`, "", "```", grid.trimEnd(), "```", "");
        } catch (e) {
          lines.push(`### ${f}: could not parse (${(e as Error).message})`, "");
        }
      } else if (/^PATTERNCHAIN_\d{2}\.CHN$/i.test(f)) {
        const c = parseChain(readFileSync(join(ptnDir, f), "utf8"));
        lines.push(`### Chain ${Number(f.slice(13, 15)) + 1}: ${c.patterns.map(padLabel).join(" → ") || "(empty)"} (repeat ${c.repeat})`, "");
      }
    }
  }
  if (samples.length) lines.push(`## Samples`, "", `${samples.length} sample files on the unit (not downloaded; use --with-samples). See samples.txt.`, "");
  if (unknown.length) lines.push("## Non-stock data", "", "Kept byte for byte, not interpreted (DOOM OS stores instruments, EQ and p-locks with projects):", "", ...unknown.map((u) => `- ${u}`), "");
  return lines.join("\n");
}

function gitCommit(store: string, message: string): string | null {
  const git = (...args: string[]) => spawnSync("git", ["-C", store, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  if (!existsSync(join(store, ".git"))) {
    if (git("init", "-q").status !== 0) return null;
  }
  git("add", "-A");
  const r = git("-c", "user.name=404-agent", "-c", "user.email=404-agent@localhost", "commit", "-q", "-m", message);
  if (r.status !== 0) return null; // nothing changed
  return git("rev-parse", "--short", "HEAD").stdout.trim();
}

export function smpSummary(bytes: Uint8Array): string {
  const i = parseSmpHeader(bytes);
  return `${i.channels === 1 ? "mono" : "stereo"} ${i.seconds.toFixed(2)} s${i.hashOk ? "" : " (header hash mismatch)"}`;
}
