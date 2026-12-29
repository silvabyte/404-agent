/**
 * "Git for projects": pull a project off the unit (read-only) into a local git repo, with
 * text renderings next to the raw files so `git diff` shows pattern changes as step grids.
 * Files we don't recognise (e.g. DOOM OS's per-project data) are kept byte for byte.
 */
import { hasGitName } from "../history/history";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, type Scope } from "effect";
import { attempt, type UnitError } from "../errors";
import type { Sp404Client } from "../device/client";
import { unknownProjectEntries } from "../device/firmware";
import { parseChain } from "../formats/chain";
import { renderGrid } from "../formats/grid";
import { padLabel, projectDir, slotFromPatternFileName } from "../formats/pads";
import { parsePadconf, type ProjectConf } from "../formats/padconf";
import { info, notes, parsePattern } from "../formats/pattern";

export interface SnapshotResult { dir: string; files: number; unknown: string[]; commit: string | null; conf: ProjectConf | null }

const walk = Effect.fnUntraced(function* (client: Sp404Client, path: string): Effect.fn.Return<Array<{ path: string; isDir: boolean }>, UnitError> {
  const out: Array<{ path: string; isDir: boolean }> = [];
  for (const e of yield* client.listDir(path)) {
    const p = `${path}/${e.name}`;
    out.push({ path: p, isDir: e.isDir });
    if (e.isDir) out.push(...(yield* walk(client, p)));
  }
  return out;
});

export const snapshotProject = Effect.fnUntraced(function* (client: Sp404Client, project1: number, store: string, opts: { withSamples?: boolean; message?: string; log?: (s: string) => void } = {}): Effect.fn.Return<SnapshotResult, UnitError, Scope.Scope> {
  const log = opts.log ?? (() => {});
  const remote = yield* attempt(() => projectDir(project1));
  const name = `PROJECT_${String(project1).padStart(2, "0")}`;
  const root = join(store, name);
  // Pulled next to the store first: if the 404 is unplugged halfway, the last snapshot is still whole.
  const pulled = yield* Effect.acquireRelease(
    attempt(() => { mkdirSync(store, { recursive: true }); return mkdtempSync(`${realpathSync(store)}-pulling-`); }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
  const raw = join(pulled, "raw");
  yield* attempt(() => mkdirSync(raw));

  const unknown = unknownProjectEntries((yield* client.listDir(remote)).map((e) => e.name));
  const samples: string[] = [];
  let files = 0;
  for (const e of yield* walk(client, remote)) {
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
    const data = yield* client.readFile(e.path, 256 << 20);
    yield* attempt(() => {
      mkdirSync(dirname(join(raw, rel)), { recursive: true });
      writeFileSync(join(raw, rel), data);
    });
    files++;
  }
  return yield* attempt(() => {
    const conf = existsSync(join(raw, "PADCONF.BIN")) ? parsePadconf(readFileSync(join(raw, "PADCONF.BIN"))) : null;
    writeFileSync(join(pulled, "README.md"), renderProject(name, pulled, conf, samples, unknown));
    writeFileSync(join(pulled, "samples.txt"), samples.sort().join("\n") + (samples.length ? "\n" : ""));
    chmodSync(pulled, 0o755); // mkdtemp makes it private
    rmSync(root, { recursive: true, force: true });
    renameSync(pulled, root);
    const commit = gitCommit(store, opts.message ?? `${name}: snapshot ${new Date().toISOString()}`);
    return { dir: root, files, unknown, commit, conf };
  });
}, Effect.scoped);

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
