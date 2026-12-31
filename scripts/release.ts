// Plan (and optionally write) the next release: version, CHANGELOG.md entry and release notes.
// .github/workflows/release.yml runs this on every push to main; it then commits, tags and
// publishes the GitHub release. Run it yourself to preview the next release:
//   bun scripts/release.ts            print what the next release would be, change nothing
//
// What counts: commits since the last v* tag that touch something outside website/, .github/
// and CHANGELOG.md (the site deploys on its own). Merge commits and "Release x.y.z" commits are left out.
//
// Version: if package.json already has a version with no tag yet (you bumped it in the
// change), that version is released. Otherwise it's a patch bump, or minor/major when any
// commit in the range has a `Release: minor` or `Release: major` line. `Release: skip`
// holds the release back (those commits go out with the next one).
//
// Notes: whatever is under "## Unreleased" in CHANGELOG.md, if anything. Otherwise the
// commit subjects, grouped by their "Area:" prefix. Either way the commit list is appended.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type Bump = "major" | "minor" | "patch";
export type Commit = { hash: string; subject: string; body: string; files: string[] };

// The site deploys on its own, and editing the next release's notes isn't a release by itself.
const NOT_RELEASED = [/^website\//, /^\.github\//, /^CHANGELOG\.md$/];
const RELEASE_COMMIT = /^Release v?\d+\.\d+\.\d+/;

export function countsForRelease(c: Commit): boolean {
  if (RELEASE_COMMIT.test(c.subject)) return false;
  return c.files.some((f) => !NOT_RELEASED.some((re) => re.test(f)));
}

/** The strongest `Release:` line across commits: skip wins, then major, minor, patch. */
export function releaseLevel(commits: Commit[]): Bump | "skip" {
  let level: Bump = "patch";
  for (const c of commits) {
    for (const m of c.body.matchAll(/^Release:\s*(major|minor|patch|skip)\s*$/gim)) {
      const v = m[1]!.toLowerCase();
      if (v === "skip") return "skip";
      if (v === "major" || (v === "minor" && level === "patch")) level = v;
    }
  }
  return level;
}

export function bump(version: string, by: Bump): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`not a plain x.y.z version: ${version}`);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (by === "major") return `${maj + 1}.0.0`;
  if (by === "minor") return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

/** The hand-written notes under "## Unreleased", without HTML comments. Empty if none. */
export function unreleasedNotes(changelog: string): string {
  const m = /^## Unreleased[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(changelog);
  return m ? m[1]!.replace(/<!--[\s\S]*?-->/g, "").trim() : "";
}

/** Commit subjects as bullets, grouped by "Area:" prefix (in first-seen order). */
export function commitNotes(commits: Commit[], repo: string): string {
  const groups = new Map<string, string[]>();
  for (const c of commits) {
    const m = /^([A-Z][\w .\/-]{0,24}):\s+(.+)$/.exec(c.subject);
    const area = m ? m[1]! : "Changes";
    const text = m ? m[2]!.charAt(0).toUpperCase() + m[2]!.slice(1) : c.subject;
    const line = `- ${text} ([${c.hash.slice(0, 7)}](https://github.com/${repo}/commit/${c.hash}))`;
    groups.set(area, [...(groups.get(area) ?? []), line]);
  }
  return [...groups].map(([area, lines]) => `### ${area}\n${lines.join("\n")}`).join("\n\n");
}

export function releaseNotes(o: { changelog: string; commits: Commit[]; repo: string; from: string; to: string }): string {
  const written = unreleasedNotes(o.changelog);
  const compare = `**Full diff:** https://github.com/${o.repo}/compare/${o.from}...${o.to}`;
  if (!written) return `${commitNotes(o.commits, o.repo)}\n\n${compare}`;
  return `${written}\n\n<details><summary>Commits</summary>\n\n${commitNotes(o.commits, o.repo)}\n\n</details>\n\n${compare}`;
}

/** Move the notes into a dated section for `version` and leave an empty "## Unreleased". */
export function updateChangelog(changelog: string, version: string, date: string, notes: string): string {
  const entry = `## ${version} (${date})\n\n${notes}\n`;
  const unreleased = /^## Unreleased[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m;
  const fresh = "## Unreleased\n\n<!-- Notes for the next release go here. Leave empty to use the commit list. -->\n\n";
  if (unreleased.test(changelog)) return changelog.replace(unreleased, () => fresh + entry + "\n");
  const firstEntry = changelog.search(/^## /m);
  if (firstEntry === -1) return `${changelog.trimEnd()}\n\n${fresh}${entry}`;
  return changelog.slice(0, firstEntry) + fresh + entry + "\n" + changelog.slice(firstEntry);
}

// --- git ---------------------------------------------------------------------------------

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

function tagExists(tag: string): boolean {
  return Bun.spawnSync(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}`]).exitCode === 0;
}

function commitsSince(tag: string): Commit[] {
  const SEP = "\x1e";
  const out = git("log", "--no-merges", "--reverse", "--name-only", `--format=${SEP}%H%x00%s%x00%b%x00`, `${tag}..HEAD`);
  return out.split(SEP).filter((s) => s.trim()).map((chunk) => {
    const [hash, subject, body, rest] = chunk.split("\x00");
    return { hash: hash!, subject: subject!, body: body!, files: (rest ?? "").split("\n").map((f) => f.trim()).filter(Boolean) };
  });
}

if (import.meta.main) {
  const write = process.argv.includes("--write");
  const root = resolve(import.meta.dir, "..");
  const repo = process.env.GITHUB_REPOSITORY ?? "silvabyte/404-agent";
  const pkgPath = resolve(root, "package.json");
  const changelogPath = resolve(root, "CHANGELOG.md");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
  const changelog = readFileSync(changelogPath, "utf8");
  const lastTag = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*").trim();
  const commits = commitsSince(lastTag).filter(countsForRelease);
  const out = (k: string, v: string) => process.env.GITHUB_OUTPUT && writeFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`, { flag: "a" });

  const level = releaseLevel(commits);
  if (commits.length === 0 || level === "skip") {
    console.log(commits.length === 0 ? `nothing to release since ${lastTag}` : `held back: a commit says "Release: skip"`);
    out("release", "false");
    process.exit(0);
  }
  const version = tagExists(`v${pkg.version}`) ? bump(pkg.version, level) : pkg.version;
  const tag = `v${version}`;
  if (tagExists(tag)) {
    if (write) throw new Error(`${tag} already exists`);
    // Main released while this branch was open. That's no fault of the branch.
    console.log(`${tag} is out already. Merge main into this branch to see its release.`);
    process.exit(0);
  }
  const notes = releaseNotes({ changelog, commits, repo, from: lastTag, to: tag });
  const date = new Date().toISOString().slice(0, 10);

  console.log(`${lastTag} -> ${tag} (${commits.length} commit${commits.length === 1 ? "" : "s"})\n\n${notes}`);
  if (write) {
    pkg.version = version;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    writeFileSync(changelogPath, updateChangelog(changelog, version, date, notes));
    const notesPath = resolve(process.env.RUNNER_TEMP ?? root, "release-notes.md");
    writeFileSync(notesPath, notes + "\n");
    out("release", "true");
    out("version", version);
    out("notes", notesPath);
  } else {
    console.log("\n(preview only: pass --write to update package.json and CHANGELOG.md)");
  }
}
