/**
 * What's on the unit, seen from here. There is one source of truth, the unit itself, and two ways to use it:
 *
 *   - Answers: `padNames` and `tempoNow` ask the unit every time. Tools use these. Nothing they return was
 *     remembered, so nothing they return can be out of date.
 *   - `watch`: the unit doesn't say when someone changes a pad or the tempo by hand, so this keeps reading, a little at
 *     a time, and calls `onChange` when something is different. What it read last (`pads`, `settingsSeen`) also names
 *     pad hits, which can't wait for an answer; `checkName` then corrects the name if it was old.
 *
 * That is the only memory of what's on the unit in the program, and it's private. To show something about the unit, ask for it;
 * don't add a copy. Changes made from here call `forget`, so they aren't taken for changes made by hand.
 */
import { Deferred, Effect } from "effect";
import type { Sp404Client } from "../device/client";
import { attempt, type UnitError } from "../errors";
import { parseKey, smpPath } from "../history/keys";
import { blockName, describeBlock, isEmpty, sampleBytes, type PadBlock } from "../formats/padblock";
import { parsePadconf } from "../formats/padconf";
import { BANKS, padLabel, projectDir } from "../formats/pads";
import { tempoHeard, type ProjectSettings, type TempoHeard } from "../formats/project";

/** Something was changed on the unit, by hand. */
export type HandChange =
  | { what: "pads"; project: number; bank: string; pads: Array<{ pad: string; name: string; was?: string; empty?: true }> }
  | { what: "settings"; project: number; settings: Record<string, unknown> };

/** A look every so often: one pad of the selected bank and one of the others. All 16 take 4 s, all 160 take 36 s. */
const TICK_MS = 250;
/** Settings come with every pad hit too; this is for when nobody plays. */
const SETTINGS_EVERY = 16;
/** A change is reported once nothing more has changed for this long: loading a kit changes 16 pads one by one. */
const SETTLE_MS = 1500;
/** How long names may hold up something that works without them, like drawing a grid. */
const PATIENCE_MS = 2000;

const bankOf = (pad: number) => Math.floor(pad / 16);
const bankPads = (bank: number) => Array.from({ length: 16 }, (_, i) => bank * 16 + i);
const ALL_PADS = Array.from({ length: 160 }, (_, i) => i);

/**
 * Pads' names as they are on the unit now, by pad index. Only the project it's in is live; the others are in their files, which the unit saves when it leaves them.
 * It doesn't save that a pad was deleted. It finds out when it opens the project and the sample isn't there, and so does this.
 */
export const readPadNames = Effect.fnUntraced(function* (client: Sp404Client, project1: number, pads: Iterable<number> = ALL_PADS, onRead?: (b: PadBlock) => void): Effect.fn.Return<string[], UnitError> {
  const names: string[] = [];
  const readLive = Effect.forEach(new Set(pads), (pad) => Effect.map(client.readPad(pad), (b) => { names[pad] = blockName(b).trim(); onRead?.(b); }), { discard: true });
  if (yield* client.whereItIs((now) => (now === project1 ? Effect.as(readLive, true) : Effect.succeed(false)))) return names;
  const dir = yield* attempt(() => projectDir(project1)), path = `${dir}/PADCONF.BIN`;
  if (!(yield* client.stat(path)) || !(yield* client.stat(`${dir}/SMPL`))) return names;
  const samples = new Set((yield* client.listDir(`${dir}/SMPL`)).map((e) => `${dir}/SMPL/${e.name}`));
  const bytes = yield* client.readFile(path);
  const saved = yield* attempt(() => parsePadconf(bytes).padNames);
  for (const pad of pads) names[pad] = samples.has(smpPath(project1, pad)) ? saved[pad]!.trim() : "";
  return names;
});

interface Seen { name: string; print: string; empty: boolean; at: number }
interface Unsettled<K> { was: Map<K, Seen>; since: number }

export interface ViewHost {
  client(): Sp404Client | null;
  /** Whether a change made from here is under way. */
  changing(): boolean;
  onChange(c: HandChange): void;
}

export class UnitView {
  private project: number | null = null;
  private pads = new Map<number, Seen>();
  private settingsSeen: { value: ProjectSettings; at: number } | null = null;
  /** Goes up whenever something seen is dropped, so that a read that began before that doesn't put old things back. */
  private epoch = 0;
  /** Banks with changes that may not be over, and how their pads were before. */
  private unsettled = new Map<number, Unsettled<number>>();
  private settingsUnsettled: { was: ProjectSettings; since: number } | null = null;
  /** Pads to read at the next look. */
  private due = new Set<number>();
  private checks = new Map<number, Deferred.Deferred<void>>();
  private bank = 0;
  private turn = 0;

  constructor(private host: ViewHost) {}

  // ---------------------------------------------------------------- answers: from the unit, every time

  private ask<A>(use: (c: Sp404Client) => Effect.Effect<A, UnitError>, none: A): Effect.Effect<A, UnitError> {
    return Effect.suspend(() => { const c = this.host.client(); return c ? use(c) : Effect.succeed(none); });
  }

  /** Names of these pads, by pad index, to go with something else. Without them (no unit, or it doesn't answer) that goes ahead unnamed. */
  padNames(pads: Iterable<number>, project1?: number): Effect.Effect<string[]> {
    return this.ask((c) => Effect.flatMap(project1 === undefined ? c.whereItIs(Effect.succeed) : Effect.succeed(project1), (p) => readPadNames(c, p, pads, this.reader(p))), []).pipe(
      Effect.timeoutOrElse({ duration: PATIENCE_MS, orElse: () => Effect.succeed<string[]>([]) }),
      Effect.orElseSucceed(() => []),
    );
  }

  /** The tempo the person hears in a project, or null if there's no unit to ask. */
  tempoNow(project1?: number): Effect.Effect<TempoHeard | null, UnitError> {
    return this.ask((c) => c.whereItIs((now, bank) => Effect.map(c.projectSettings(project1 ?? now), (s) => tempoHeard(s, bank))), null);
  }

  // ---------------------------------------------------------------- watching

  /** The unit is in this project, with this bank selected (0-based). */
  at(project1: number, bank: number): void {
    if (project1 !== this.project) {
      this.forgetAll();
      this.project = project1;
    } else if (bank === this.bank) return;
    this.bank = bank;
    this.lookAt(bankPads(bank));
  }

  private lookAt(pads: number[]) { for (const p of pads) this.due.add(p); }

  /** Something happened on the unit that may have changed anything. */
  lookAgain(): void { this.lookAt(bankPads(this.bank)); }

  forgetAll(): void {
    this.epoch++;
    this.project = null;
    this.pads.clear();
    this.unsettled.clear();
    this.due.clear();
    this.settingsSeen = this.settingsUnsettled = null;
  }

  /** These history keys were changed from here. */
  forget(keys: string[]): void {
    for (const key of keys) {
      const k = parseKey(key);
      if (k.kind === "fx" || k.project !== this.project) continue;
      this.epoch++;
      if (k.kind === "project") this.settingsSeen = this.settingsUnsettled = null;
      else {
        const pad = k.kind === "file" ? k.smpPad : k.pad;
        if (pad !== null) this.forgetPad(pad);
        // Another file of the project, like PADCONF.BIN: that can be anything, except for patterns.
        else if (k.kind === "file" && !/\/PTN\//i.test(k.path)) {
          const { project } = this;
          this.forgetAll();
          this.project = project;
          return this.lookAgain();
        }
      }
    }
  }

  private forgetPad(pad: number) {
    this.pads.delete(pad);
    this.unsettled.get(bankOf(pad))?.was.delete(pad);
    this.due.add(pad);
  }

  /** Whether what's read now could be halfway a change of our own, or a project that's still loading. */
  private get unsteady(): boolean { const c = this.host.client(); return this.host.changing() || !!c?.away || !!c?.loading; }

  /** Takes in pads read now. What's read across a change of our own is dropped. */
  private reader(project1: number): (b: PadBlock) => void {
    const { epoch } = this, unsteady = this.unsteady;
    return (b) => {
      if (project1 !== this.project || epoch !== this.epoch) return;
      if (unsteady || this.unsteady) return this.forgetPad(b.pad);
      this.sawPad(b);
    };
  }

  private sawPad(b: PadBlock) {
    const before = this.pads.get(b.pad);
    const now: Seen = { name: blockName(b).trim(), print: JSON.stringify([sampleBytes(b), describeBlock(b, null)]), empty: isEmpty(b), at: Date.now() };
    this.pads.set(b.pad, now);
    if (!before || before.print === now.print) return;
    const bank = bankOf(b.pad);
    let u = this.unsettled.get(bank);
    if (!u) this.unsettled.set(bank, u = { was: new Map(), since: now.at });
    if (!u.was.has(b.pad)) u.was.set(b.pad, before);
    u.since = now.at;
  }

  /** Settings the unit sent, asked for or not. */
  sawSettings(s: ProjectSettings): void {
    if (s.project !== this.project || this.unsteady) return;
    const before = this.settingsSeen?.value, at = Date.now();
    this.settingsSeen = { value: s, at };
    if (!before || same(before, s)) return;
    this.settingsUnsettled = { was: this.settingsUnsettled?.was ?? before, since: at };
  }

  /** The pad's name as last seen. Only to label what can't wait; follow up with checkName. */
  lastName(pad: number): string { return this.pads.get(pad)?.name ?? ""; }

  /** Make sure the name just used for this pad was right, and give the right one if it wasn't. */
  checkName(pad: number, correct: (name: string) => void): void {
    const client = this.host.client();
    if (!client) return;
    let check = this.checks.get(pad);
    if (!check) {
      const done = (check = Deferred.makeUnsafe<void>());
      this.checks.set(pad, done);
      Effect.runFork(Effect.ignore(this.read(client, [pad])).pipe(Effect.ensuring(Effect.suspend(() => { this.checks.delete(pad); return Deferred.succeed(done, undefined); }))));
    }
    Effect.runFork(Effect.andThen(Deferred.await(check), Effect.sync(() => { const now = this.pads.get(pad); if (now) correct(now.name); })));
  }

  /** Done when the names being checked are right. */
  checked(): Effect.Effect<void> {
    return Effect.suspend(() => Effect.forEach([...this.checks.values()], (d) => Deferred.await(d), { discard: true })).pipe(
      // The corrections run right after the checks.
      Effect.andThen(Effect.yieldNow),
      Effect.timeoutOrElse({ duration: PATIENCE_MS, orElse: () => Effect.void }),
    );
  }

  private read(client: Sp404Client, pads: number[]): Effect.Effect<void, UnitError> {
    return client.whereItIs((now) => {
      if (now !== this.project) return Effect.void;
      const saw = this.reader(now);
      return Effect.forEach(pads, (p) => Effect.map(client.readPad(p), saw), { discard: true });
    });
  }

  /** Keep looking, until interrupted. */
  watch(client: Sp404Client): Effect.Effect<void> {
    const look = Effect.suspend(() => (this.project === null || this.unsteady ? Effect.void : this.look(client)));
    // One that fails is made up for by the next. A broken link ends the scope this runs in.
    return Effect.forever(Effect.andThen(Effect.sleep(TICK_MS), Effect.ignore(look)));
  }

  private look(client: Sp404Client): Effect.Effect<void, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const { turn, bank } = this;
      this.turn = (turn + 1) % 144;
      const pads = new Set(this.due).add(bank * 16 + (turn % 16)).add((bank * 16 + 16 + turn) % 160);
      this.due.clear();
      for (const [b, u] of this.unsettled) if (Date.now() - u.since >= SETTLE_MS) for (const p of bankPads(b)) pads.add(p);
      yield* this.read(client, [...pads]);
      const settle = this.settingsUnsettled;
      if (turn % SETTINGS_EVERY === 0 || (settle && Date.now() - settle.since >= SETTLE_MS) || !this.settingsSeen) yield* Effect.ignore(client.projectSettings(this.project ?? 1));
      this.report(settle);
    });
  }

  /** Report what changed and has stayed the same since. */
  private report(settle: { since: number } | null) {
    const project = this.project, quiet = (since: number) => Date.now() - since >= SETTLE_MS;
    if (project === null || this.unsteady) return;
    for (const [bank, u] of [...this.unsettled]) {
      if (!quiet(u.since)) continue;
      this.unsettled.delete(bank);
      const pads = [...u.was].sort(([a], [b]) => a - b).flatMap(([pad, was]) => {
        const now = this.pads.get(pad);
        // Changed and changed back is no change.
        if (!now || now.print === was.print) return [];
        return [{ pad: padLabel(pad), name: now.name, ...(was.name !== now.name ? { was: was.name } : {}), ...(now.empty ? { empty: true as const } : {}) }];
      });
      if (pads.length) this.host.onChange({ what: "pads", project, bank: BANKS[bank]!, pads });
    }
    const u = this.settingsUnsettled, now = this.settingsSeen?.value;
    if (!u || !now || u !== settle || !quiet(u.since)) return;
    this.settingsUnsettled = null;
    const settings = changedSettings(u.was, now);
    if (Object.keys(settings).length) this.host.onChange({ what: "settings", project, settings });
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function changedSettings(was: ProjectSettings, now: ProjectSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["name", "tempo", "tempoSelect"] as const) if (was[k] !== now[k]) out[k] = now[k];
  const banks = now.banks.filter((b, i) => !same(b, was.banks[i]));
  if (banks.length) out.banks = banks;
  return out;
}
