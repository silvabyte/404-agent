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
 * The before/after commits go on an undo stack (persisted, so it survives restarts), unless nothing changed.
 * Undo writes the "before" contents back to the unit; redo writes the "after" contents.
 * Undo and redo are themselves committed, so `git log` is the complete record.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Cause, Effect, Exit, Semaphore } from "effect";
import { attempt, messageOf, Problem, type UnitError } from "../errors";
import { GIT } from "./git";

export interface UnitIO {
  /** Give `each` the current contents of these keys on the unit, or null for what doesn't exist there. In any order. */
  read(keys: string[], each: (key: string, data: Uint8Array | null) => Effect.Effect<void, UnitError>): Effect.Effect<void, UnitError>;
  /** Write keys to the unit (null = remove). Returns warnings for anything it couldn't fully restore. */
  write(changes: Array<{ key: string; data: Uint8Array | null }>): Effect.Effect<string[], UnitError>;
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

/** `id` is null if nothing changed, so there's nothing to undo. */
export interface ChangeInfo { id: number | null; label: string; commit: string; changed: string[]; drift: string[] }

interface Stacks { nextId: number; undo: Entry[]; redo: Entry[] }

/**
 * A path with .git (or .gitattributes, or FAT's git~1) in it. Copied into a git repo, a .git folder from the unit would bring its own config,
 * and git runs commands from that.
 */
export const hasGitName = (path: string) => path.split("/").some((s) => /^(\.git|git~)/i.test(s));

const MAX_UNDO = 1000;

/** Out of reach of a terminal's Ctrl-C. On Windows a hidden console of its own does that; detached, git's own children would each open a window. */
const APART = process.platform === "win32" ? { windowsHide: true } : { detached: true };

export class History {
  /** One change, undo or redo at a time. */
  private lock = Semaphore.makeUnsafe(1);

  constructor(readonly dir: string, private io: UnitIO) {}

  /** In a session of its own: Ctrl-C reaches every program in the terminal's, and this one has a change to record. */
  private git(args: string[]) {
    const r = Bun.spawnSync([...GIT, "-C", this.dir, "-c", "user.name=404-agent", "-c", "user.email=404-agent@localhost", "-c", "commit.gpgsign=false", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...APART });
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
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
      "- `instruments/PROJECT_nn/A1.json`: the DOOM OS instrument on a pad (readable settings plus the raw record)",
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

  /** Changes take turns, and run to their end even if the caller goes away: half a change with no record can't be undone. */
  private serial<A, E>(change: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.uninterruptible(this.lock.withPermit(change));
  }

  /** Waits for the change under way, if there is one. */
  settled(): Effect.Effect<void> { return this.lock.withPermit(Effect.void); }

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
  private commit(message: string, allowEmpty = false): { commit: string; changed: string[] } {
    this.gitText(["add", "-A"]);
    const changed = String(this.git(["diff", "--cached", "--name-only"]).stdout).split("\n").filter(Boolean);
    if (!changed.length && !allowEmpty) return { commit: this.head(), changed };
    this.gitText(["commit", "-q", ...(changed.length ? [] : ["--allow-empty"]), "-m", message]);
    return { commit: this.head(), changed };
  }

  /** Read keys from the unit into the mirror. */
  private capture(keys: string[]): Effect.Effect<void, UnitError> {
    return this.io.read(keys, (k, data) => attempt(() => this.mirrorWrite(k, data)));
  }

  /**
   * Make a change to the unit under version control. `keys` must cover everything `apply`
   * can touch. If `apply` fails part-way, whatever it did change is still recorded (and can
   * be undone) before the error is passed on. So is a change that can't be read back because
   * the cable came out: the unit may have it, and undo must not skip to the change before.
   */
  change<R, E>(label: string, keys: string[], apply: Effect.Effect<R, E>): Effect.Effect<{ result: R; change: ChangeInfo }, E | UnitError> {
    return this.serial(Effect.gen({ self: this }, function* () {
      const uniq = [...new Set(keys)];
      // Keys we've recorded before and that now read differently were changed on the unit by hand.
      const { known, prior } = yield* attempt(() => {
        this.init();
        return {
          known: new Set(String(this.git(["ls-files", "--", ...uniq]).stdout).split("\n").filter(Boolean)),
          prior: new Map(uniq.map((k) => [k, this.mirrorRead(k)])),
        };
      });
      yield* this.capture(uniq);
      const { drift, before } = yield* attempt(() => {
        const drift = uniq.filter((k) => known.has(k) && !same(prior.get(k)!, this.mirrorRead(k)));
        this.commit(drift.length ? `sync: changed on the unit by hand before "${label}"` : `baseline: unit state before "${label}"`);
        return { drift, before: this.head() };
      });
      const applied = yield* Effect.exit(apply);
      const readBack = yield* Effect.exit(this.capture(uniq));
      if (Exit.isFailure(applied) || Exit.isFailure(readBack)) {
        const cause: Cause.Cause<E | UnitError> = Exit.isFailure(applied) ? applied.cause : (readBack as Exit.Failure<void, UnitError>).cause;
        yield* attempt(() => {
          const partial = this.commit(`partial: ${label} (failed: ${messageOf(Cause.squash(cause))})`);
          if (partial.changed.length || Exit.isFailure(readBack)) this.push({ label: `${label} (failed part-way)`, keys: uniq, before, after: partial.commit });
        });
        return yield* Effect.failCause(cause);
      }
      return yield* attempt(() => {
        const id = this.loadStacks().nextId;
        const { commit, changed } = this.commit(`${label}\n\n404-agent change #${id}`);
        // An undo that puts nothing back would look like it did, and pushing one would clear what can be redone.
        if (!changed.length) return { result: applied.value, change: { id: null, label, commit, changed, drift } };
        this.push({ label, keys: uniq, before, after: commit });
        return { result: applied.value, change: { id, label, commit, changed, drift } };
      });
    }));
  }

  private push(e: Omit<Entry, "id" | "at">) {
    const s = this.loadStacks();
    s.undo.push({ ...e, id: s.nextId++, at: new Date().toISOString() });
    s.redo = [];
    this.saveStacks(s);
  }

  /** Put `target` ("before" or "after") contents of an entry back on the unit. */
  private restore(e: Entry, target: "before" | "after", label: string): Effect.Effect<{ commit: string; changed: string[]; warnings: string[] }, UnitError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.capture(e.keys);
      const commit = target === "before" ? e.before : e.after;
      const { drifted, drift, changes } = yield* attempt(() => {
        const expected = target === "before" ? e.after : e.before;
        return {
          drifted: e.keys.filter((k) => !same(this.mirrorRead(k), this.contentAt(expected, k))),
          drift: this.commit(`sync: unit state before ${label}`),
          changes: e.keys.map((key) => ({ key, data: this.contentAt(commit, key) })).filter((c) => !same(c.data, this.mirrorRead(c.key))),
        };
      });
      const warnings = changes.length ? yield* this.io.write(changes) : [];
      yield* this.capture(e.keys);
      return yield* attempt(() => {
        const done = this.commit(`${label}\n\n404-agent change #${e.id}`, true);
        const notRestored = e.keys.filter((k) => !k.startsWith("fx/") && !same(this.mirrorRead(k), this.contentAt(commit, k)));
        if (drifted.length) warnings.push(`changed on the unit since this change was made (saved in commit ${drift.commit}): ${drifted.join(", ")}`);
        if (notRestored.length) warnings.push(`didn't take effect on the unit: ${notRestored.join(", ")}`);
        return { commit: done.commit, changed: done.changed, warnings };
      });
    });
  }

  /** Walk `steps` entries from one stack to the other, putting each one's state back on the unit. */
  private walk(steps: number, from: "undo" | "redo", to: "undo" | "redo", target: "before" | "after") {
    return this.serial(Effect.gen({ self: this }, function* () {
      yield* attempt(() => this.init());
      const out: Array<{ id: number; label: string; commit: string; changed: string[]; warnings: string[] }> = [];
      for (let i = 0; i < steps; i++) {
        const s = this.loadStacks();
        const e = s[from].pop();
        if (!e) break;
        const r = yield* this.restore(e, target, `${from} #${e.id}: ${e.label}`);
        s[to].push(e);
        yield* attempt(() => this.saveStacks(s));
        out.push({ id: e.id, label: e.label, ...r });
      }
      return out;
    }));
  }

  undo(steps = 1) { return this.walk(steps, "undo", "redo", "before"); }
  redo(steps = 1) { return this.walk(steps, "redo", "undo", "after"); }

  stacks(limit = 20) {
    const s = this.loadStacks();
    const show = (e: Entry) => ({ id: e.id, label: e.label, at: e.at, keys: e.keys });
    // Not slice(-limit): slice(-0) is all of it.
    const newest = (es: Entry[]) => es.slice(Math.max(0, es.length - limit)).reverse().map(show);
    return { undo: newest(s.undo), redo: newest(s.redo), undoDepth: s.undo.length, redoDepth: s.redo.length };
  }

  /** The latest commits, one per line. */
  log(limit = 20): string {
    if (!existsSync(join(this.dir, ".git"))) return "no changes yet";
    return String(this.git(["log", `-${limit}`, "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M"]).stdout);
  }

  /** The diff a change made (text keys show as readable diffs). */
  diff(id: number): Effect.Effect<string, Problem> {
    return Effect.suspend(() => {
      const s = this.loadStacks();
      const e = [...s.undo, ...s.redo].find((x) => x.id === id);
      return e ? Effect.sync(() => this.showDiff(e)) : Effect.fail(new Problem({ message: `no change #${id} on the undo or redo stack` }));
    });
  }

  private showDiff(e: Entry): string {
    return String(this.git(["diff", "--stat", "-p", "--text", e.before, e.after, "--", ...e.keys.filter((k) => !k.startsWith("files/") || /\.(CHN|json|txt)$/i.test(k))]).stdout)
      + String(this.git(["diff", "--stat", e.before, e.after, "--", ...e.keys.filter((k) => k.startsWith("files/"))]).stdout);
  }
}

function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}
