import { describe, expect, test } from "bun:test";
import { bump, commitNotes, countsForRelease, releaseLevel, releaseNotes, unreleasedNotes, updateChangelog, type Commit } from "../scripts/release";

const c = (subject: string, files: string[], body = "", hash = "abcdef1234567890"): Commit => ({ hash, subject, body, files });
const REPO = "silvabyte/404-agent";

describe("release", () => {
  test("site-only, CI-only, notes-only and release commits don't count; anything else does", () => {
    expect(countsForRelease(c("Website: copy", ["website/src/index.html"]))).toBe(false);
    expect(countsForRelease(c("CI: deploy", [".github/workflows/site.yml", "website/package.json"]))).toBe(false);
    expect(countsForRelease(c("Release 0.4.0", ["package.json"]))).toBe(false);
    expect(countsForRelease(c("Notes for the next release", ["CHANGELOG.md"]))).toBe(false);
    expect(countsForRelease(c("README: opening", ["README.md"]))).toBe(true);
    expect(countsForRelease(c("Drills: fix", ["website/x", "src/live/session.ts"]))).toBe(true);
  });

  test("bump level: patch by default, the strongest Release: line wins, skip holds it", () => {
    expect(releaseLevel([c("a", ["src/a"])])).toBe("patch");
    expect(releaseLevel([c("a", ["src/a"], "Release: minor"), c("b", ["src/b"], "text\n\nRelease: patch")])).toBe("minor");
    expect(releaseLevel([c("a", ["src/a"], "release: MAJOR"), c("b", ["src/b"], "Release: minor")])).toBe("major");
    expect(releaseLevel([c("a", ["src/a"], "Release: major"), c("b", ["src/b"], "Release: skip")])).toBe("skip");
    expect(releaseLevel([c("a", ["src/a"], "this is not a Release: minor line")])).toBe("patch");
  });

  test("bump", () => {
    expect(bump("0.4.0", "patch")).toBe("0.4.1");
    expect(bump("0.4.9", "minor")).toBe("0.5.0");
    expect(bump("0.4.9", "major")).toBe("1.0.0");
    expect(() => bump("1.0.0-beta.1", "patch")).toThrow();
  });

  test("commit notes are grouped by Area: prefix, in first-seen order", () => {
    const notes = commitNotes([
      c("Drills: cut a take to the click", [], "", "1111111aaaa"),
      c("play_pattern with no notes is a plain click", [], "", "2222222bbbb"),
      c("Drills: on near-ties, line up on the one", [], "", "3333333cccc"),
    ], REPO);
    expect(notes).toBe([
      "### Drills",
      `- Cut a take to the click ([1111111](https://github.com/${REPO}/commit/1111111aaaa))`,
      `- On near-ties, line up on the one ([3333333](https://github.com/${REPO}/commit/3333333cccc))`,
      "",
      "### Changes",
      `- play_pattern with no notes is a plain click ([2222222](https://github.com/${REPO}/commit/2222222bbbb))`,
    ].join("\n"));
  });

  const LOG = "# Changelog\n\nintro\n\n## Unreleased\n\n<!-- hint -->\n\n### Fixes\n- a fix\n\n## 0.4.0 (2026-12-29)\n\nold notes\n";

  test("hand-written Unreleased notes are used, with the commits folded under them", () => {
    expect(unreleasedNotes(LOG)).toBe("### Fixes\n- a fix");
    expect(unreleasedNotes("# Changelog\n\n## Unreleased\n\n<!-- hint -->\n\n## 0.4.0\n")).toBe("");
    expect(unreleasedNotes("# Changelog\n\n## Unreleased\n\n- last entry in the file\n")).toBe("- last entry in the file");
    const notes = releaseNotes({ changelog: LOG, commits: [c("Fix: x", ["src/x"], "", "abc1234def")], repo: REPO, from: "v0.4.0", to: "v0.4.1" });
    expect(notes).toStartWith("### Fixes\n- a fix\n\n<details><summary>Commits</summary>\n\n### Fix\n- X (");
    expect(notes).toEndWith(`**Full diff:** https://github.com/${REPO}/compare/v0.4.0...v0.4.1`);
  });

  test("without hand-written notes, the release lists the commits", () => {
    const empty = "# Changelog\n\n## Unreleased\n\n## 0.4.0\n";
    expect(releaseNotes({ changelog: empty, commits: [c("Fix: x", ["src/x"])], repo: REPO, from: "v0.4.0", to: "v0.4.1" })).toStartWith("### Fix\n- X (");
  });

  test("the changelog gets a dated entry and a fresh, empty Unreleased", () => {
    const next = updateChangelog(LOG, "0.4.1", "2027-01-02", "### Fixes\n- a fix");
    expect(next).toBe(
      "# Changelog\n\nintro\n\n## Unreleased\n\n<!-- Notes for the next release go here. Leave empty to use the commit list. -->\n\n" +
        "## 0.4.1 (2027-01-02)\n\n### Fixes\n- a fix\n\n## 0.4.0 (2026-12-29)\n\nold notes\n",
    );
    expect(unreleasedNotes(next)).toBe("");
    // No Unreleased heading: the entry goes above the newest one.
    expect(updateChangelog("# Changelog\n\n## 0.4.0\n\nold\n", "0.4.1", "2027-01-02", "- x")).toContain("## 0.4.1 (2027-01-02)\n\n- x\n\n## 0.4.0\n");
  });
});
