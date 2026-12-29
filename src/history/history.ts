/**
 * Version control for everything 404-agent changes on the unit.
 *
 * Each piece of unit state a change touches has a key (a file on the unit, a pad's
 * parameters, a project's settings, the effect values we set). The history keeps a git
 * mirror of those keys. A change:
 *   1. reads the keys from the unit and commits them if they drifted (changed on the unit
 *      by hand since we last looked), so nothing is ever lost,
 *   2. applies the change,
 *   3. reads the keys back and commits the result.
 * The before/after commits go on an undo stack (persisted, so it survives restarts).
 * Undo writes the "before" contents back to the unit; redo writes the "after" contents.
 * Undo and redo are themselves committed, so `git log` is the complete record.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface UnitIO {
  /** Current contents of a key on the unit, or null if it doesn't exist there. */
  read(key: string): Promise<Uint8Array | null>;
  /** Write keys to the unit (null = remove). Returns warnings for anything it couldn't fully restore. */
  write(changes: Array<{ key: string; data: Uint8Array | null }>): Promise<string[]>;
}

export interface Entry {
  id: number;
  label: string;
  at: string;
  keys: string[];
  /** Commit holding the keys as they were before the change. */
  before: string;
  /** Commit holding the keys after it. */
  after: string;
}

export interface ChangeInfo { id: number; label: string; commit: string; changed: string[]; drift: string[] }

interface Stacks { nextId: number; undo: Entry[]; redo: Entry[] }

/**
 * A path with .git (or .gitattributes, or FAT's git~1) in it. Copied into a git repo, a .git folder from the unit would bring its own config,
 * and git runs commands from that.
 */
export const hasGitName = (path: string) => path.split("/").some((s) => /^(\.git|git~)/i.test(s));

const MAX_UNDO = 1000;

export class History {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string, private io: UnitIO) {}

  private git(args: string[], input?: string) {
    return spawnSync("git", ["-C", this.dir, "-c", "user.name=404-agent", "-c", "user.email=404-agent@localhost", "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "buffer", input, maxBuffer: 1 << 30 });
  }

  private gitText(args: string[]): string {
    const r = this.git(args);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).trim()}`);
    return String(r.stdout).trim();
  }

  private init() {
    if (existsSync(join(this.dir, ".git"))) return;
    mkdirSync(this.dir, { recursive: true });
    this.gitText(["init", "-q"]);
    writeFileSync(join(this.dir, ".gitignore"), "stacks.json\n");
    writeFileSync(join(this.dir, "README.md"), [
      "# 404-agent change history",
      "",
      "Every change 404-agent made to the SP-404MKII, as git commits. Layout:",
      "",
      "- `files/dev/...`: files on the unit's internal storage; `files/sd/...`: on its SD card",
      "- `pads/PROJECT_nn/A1.json`: a pad's parameters (readable fields plus the raw block)",
      "- `projects/PROJECT_nn.json`: project settings (tempo, bank tempo/volume/protect, name)",
      "- `fx/*.json`: effect values set over MIDI (the unit can't be asked for them)",
      "",
      "Commits named `sync:` record changes made on the unit by hand, picked up before a change; `baseline:` commits record state seen for the first time.",
      "Use the `undo`/`redo` MCP tools (or `404-agent undo`) rather than editing this repo.",
      "",
    ].join("\n"));
    this.gitText(["add", "-A"]);
    this.gitText(["commit", "-q", "-m", "history started"]);
  }

  private loadStacks(): Stacks {
    try {
      return JSON.parse(readFileSync(join(this.dir, "stacks.json"), "utf8"));
    } catch {
      return { nextId: 1, undo: [], redo: [] };
    }
  }

  private saveStacks(s: Stacks) {
    if (s.undo.length > MAX_UNDO) s.undo.splice(0, s.undo.length - MAX_UNDO);
    writeFileSync(join(this.dir, "stacks.json"), JSON.stringify(s, null, 1) + "\n");
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.lock.then(fn, fn);
    this.lock = p.catch(() => {});
    return p;
  }

  private mirrorPath(key: string) {
    if (key.split("/").some((s) => s === ".." || s === "." || !s)) throw new Error(`bad history key ${key}`);
    if (hasGitName(key)) throw new Error(`${key}: files with git names can't be changed`);
    return join(this.dir, key);
  }

  private mirrorRead(key: string): Uint8Array | null {
    const p = this.mirrorPath(key);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
  }

  private mirrorWrite(key: string, data: Uint8Array | null) {
    const p = this.mirrorPath(key);
    if (data === null) rmSync(p, { force: true });
    else { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); }
  }

  /** A key's contents at a commit (null if it didn't exist then). */
  contentAt(commit: string, key: string): Uint8Array | null {
    const r = this.git(["show", `${commit}:${key}`]);
    return r.status === 0 ? new Uint8Array(r.stdout) : null;
  }

  private head(): string {
    return this.gitText(["rev-parse", "--short", "HEAD"]);
  }

  /** Commit if anything changed; returns the new HEAD and the keys that changed. */
  private commit(message: string, keys: string[], allowEmpty = false): { commit: string; changed: string[] } {
    void keys;
    this.gitText(["add", "-A"]);
    const changed = String(this.git(["diff", "--cached", "--name-only"]).stdout).split("\n").filter(Boolean);
    if (!changed.length && !allowEmpty) return { commit: this.head(), changed };
    this.gitText(["commit", "-q", ...(changed.length ? [] : ["--allow-empty"]), "-m", message]);
    return { commit: this.head(), changed };
  }

  /** Read keys from the unit into the mirror. */
  private async capture(keys: string[]) {
    for (const k of keys) this.mirrorWrite(k, await this.io.read(k));
  }

  /**
   * Make a change to the unit under version control. `keys` must cover everything `apply`
   * can touch. If `apply` fails part-way, whatever it did change is still recorded (and can
   * be undone) before the error is rethrown.
   */
  change<R>(label: string, keys: string[], apply: () => Promise<R>): Promise<{ result: R; change: ChangeInfo }> {
    return this.serial(async () => {
      this.init();
      const uniq = [...new Set(keys)];
      // Keys we've recorded before and that now read differently were changed on the unit by hand.
      const known = new Set(String(this.git(["ls-files", "--", ...uniq]).stdout).split("\n").filter(Boolean));
      const prior = new Map(uniq.map((k) => [k, this.mirrorRead(k)]));
      await this.capture(uniq);
      const drift = uniq.filter((k) => known.has(k) && !same(prior.get(k)!, this.mirrorRead(k)));
      this.commit(drift.length ? `sync: changed on the unit by hand before "${label}"` : `baseline: unit state before "${label}"`, uniq);
      const before = this.head();
      let result: R;
      try {
        result = await apply();
      } catch (e) {
        await this.capture(uniq).catch(() => {});
        const partial = this.commit(`partial: ${label} (failed: ${(e as Error).message})`, uniq);
        if (partial.changed.length) this.push({ label: `${label} (failed part-way)`, keys: uniq, before, after: partial.commit });
        throw e;
      }
      await this.capture(uniq);
      const s = this.loadStacks();
      const id = s.nextId;
      const { commit, changed } = this.commit(`${label}\n\n404-agent change #${id}`, uniq, true);
      this.push({ label, keys: uniq, before, after: commit });
      return { result, change: { id, label, commit, changed, drift } };
    });
  }

  private push(e: Omit<Entry, "id" | "at">) {
    const s = this.loadStacks();
    s.undo.push({ ...e, id: s.nextId++, at: new Date().toISOString() });
    s.redo = [];
    this.saveStacks(s);
  }

  /** Put `target` ("before" or "after") contents of an entry back on the unit. */
  private async restore(e: Entry, target: "before" | "after", label: string) {
    await this.capture(e.keys);
    const expected = target === "before" ? e.after : e.before;
    const drifted = e.keys.filter((k) => !same(this.mirrorRead(k), this.contentAt(expected, k)));
    const drift = this.commit(`sync: unit state before ${label}`, e.keys);
    const commit = target === "before" ? e.before : e.after;
    const changes = e.keys
      .map((key) => ({ key, data: this.contentAt(commit, key) }))
      .filter((c) => !same(c.data, this.mirrorRead(c.key)));
    const warnings = changes.length ? await this.io.write(changes) : [];
    await this.capture(e.keys);
    const done = this.commit(`${label}\n\n404-agent change #${e.id}`, e.keys, true);
    const notRestored = e.keys.filter((k) => !k.startsWith("fx/") && !same(this.mirrorRead(k), this.contentAt(commit, k)));
    if (drifted.length) warnings.push(`changed on the unit since this change was made (saved in commit ${drift.commit}): ${drifted.join(", ")}`);
    if (notRestored.length) warnings.push(`didn't take effect on the unit: ${notRestored.join(", ")}`);
    return { commit: done.commit, changed: done.changed, warnings };
  }

  undo(steps = 1) {
    return this.serial(async () => {
      this.init();
      const out = [];
      for (let i = 0; i < steps; i++) {
        const s = this.loadStacks();
        const e = s.undo.pop();
        if (!e) break;
        const r = await this.restore(e, "before", `undo #${e.id}: ${e.label}`);
        s.redo.push(e);
        this.saveStacks(s);
        out.push({ id: e.id, label: e.label, ...r });
      }
      return out;
    });
  }

  redo(steps = 1) {
    return this.serial(async () => {
      this.init();
      const out = [];
      for (let i = 0; i < steps; i++) {
        const s = this.loadStacks();
        const e = s.redo.pop();
        if (!e) break;
        const r = await this.restore(e, "after", `redo #${e.id}: ${e.label}`);
        s.undo.push(e);
        this.saveStacks(s);
        out.push({ id: e.id, label: e.label, ...r });
      }
      return out;
    });
  }

  stacks(limit = 20) {
    const s = this.loadStacks();
    const show = (e: Entry) => ({ id: e.id, label: e.label, at: e.at, keys: e.keys });
    return { undo: s.undo.slice(-limit).reverse().map(show), redo: s.redo.slice(-limit).reverse().map(show), undoDepth: s.undo.length, redoDepth: s.redo.length };
  }

  log(limit = 20): string {
    if (!existsSync(join(this.dir, ".git"))) return "no changes yet";
    return String(this.git(["log", `-${limit}`, "--stat", "--format=%h %ad %s", "--date=iso"]).stdout);
  }

  /** The diff a change made (text keys show as readable diffs). */
  diff(id: number): string {
    const s = this.loadStacks();
    const e = [...s.undo, ...s.redo].find((x) => x.id === id);
    if (!e) throw new Error(`no change #${id} on the undo or redo stack`);
    return String(this.git(["diff", "--stat", "-p", "--text", e.before, e.after, "--", ...e.keys.filter((k) => !k.startsWith("files/") || /\.(CHN|json|txt)$/i.test(k))]).stdout)
      + String(this.git(["diff", "--stat", e.before, e.after, "--", ...e.keys.filter((k) => k.startsWith("files/"))]).stdout);
  }
}

function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}
