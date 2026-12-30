/**
 * Putting DOOM OS instruments on pads. DOOM OS reads a project's instrument file when it opens the project, and writes it
 * again when it leaves, so the file is only changed while another project is open. An instrument belongs to a pad if the
 * pad's sample has the size and name in its record, so those are taken from the pad itself.
 */
import { Effect } from "effect";
import type { Sp404Client } from "../device/client";
import { attempt, Problem, type UnitError } from "../errors";
import { bindingsPath, buildBindings, parseBindings, type Binding, type Bindings, type InstrumentType } from "../formats/bindings";
import { blockFromPadconf, rawName, sampleBytes } from "../formats/padblock";
import { padLabel, projectDir } from "../formats/pads";

export interface InstrumentSettings { type: InstrumentType; settings: number[] }

/** How long DOOM OS gets to link instruments after it has opened their project. */
const LINK_MS = 6000;

const NONE: Bindings = { instruments: [], others: [] };

export const readInstruments = (c: Sp404Client, project1: number): Effect.Effect<Bindings, UnitError> => Effect.gen(function* () {
  const path = yield* attempt(() => bindingsPath(project1));
  if (!(yield* c.stat(path))) return NONE;
  const file = yield* c.readFile(path);
  return yield* attempt(() => parseBindings(file));
});

/** The project's file of pad settings, which the unit writes when it leaves the project. */
const savedPads = Effect.fnUntraced(function* (c: Sp404Client, project1: number) {
  const conf = yield* c.readFile(`${projectDir(project1)}/PADCONF.BIN`);
  if (conf[8] !== 3) return yield* new Problem({ message: `project ${project1} is in an older format. Open and save it on the unit first` });
  return (pad: number) => blockFromPadconf(conf, pad);
});

/** Put these instruments on their pads (null: none), and leave the others alone. The pads' samples have to be there already. */
export const changeInstruments = (c: Sp404Client, project1: number, wanted: Map<number, Binding | (InstrumentSettings & { pad: number }) | null>): Effect.Effect<void, UnitError> =>
  c.withReload(project1, Effect.gen(function* () {
    const path = yield* attempt(() => bindingsPath(project1));
    for (const ext of [".TMP", ".BAK"]) {
      if (yield* c.stat(path.replace(/\.DAT$/, ext))) return yield* new Problem({ message: `DOOM OS hasn't finished saving project ${project1}'s instruments. Open the project on the unit, then try again` });
    }
    const now = yield* readInstruments(c, project1);
    const instruments = now.instruments.filter((i) => !wanted.has(i.pad));
    const put = [...wanted.values()].filter((w) => w !== null);
    const saved = put.length ? yield* savedPads(c, project1) : null;
    for (const w of put) {
      const b = saved!(w.pad);
      if (!sampleBytes(b)) return yield* new Problem({ message: `pad ${padLabel(w.pad)} in project ${project1} is empty, so an instrument can't go on it` });
      instruments.push({ id: 0, ...w, sampleBytes: sampleBytes(b), name: rawName(b) });
    }
    const next = { instruments, others: now.others };
    if (!instruments.length && !next.others.length) { yield* c.deleteFile(path); return; }
    const before = buildBindings(now), after = buildBindings(next);
    if (!Buffer.from(before).equals(Buffer.from(after))) yield* c.writeFile(path, after);
  }));

/** Which of these pads DOOM OS has linked to their instruments. It gives those an ID and saves the file. */
export const linkedPads = (c: Sp404Client, project1: number, pads: number[]): Effect.Effect<Set<number>, UnitError> =>
  c.inProject(project1, Effect.gen(function* () {
    const until = Date.now() + LINK_MS;
    for (;;) {
      // It may be writing the file right now.
      const now = yield* Effect.orElseSucceed(readInstruments(c, project1), () => NONE);
      const linked = new Set(now.instruments.filter((i) => i.id && pads.includes(i.pad)).map((i) => i.pad));
      if (linked.size === pads.length || Date.now() >= until) return linked;
      yield* Effect.sleep(500);
    }
  }));
