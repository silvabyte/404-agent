/**
 * Reads and writes history keys on a real (or simulated) unit. This is where "put this
 * state back" turns into protocol: file writes (with a project reload where the unit
 * caches files), pad imports and set-parameters, project set-parameters, and MIDI CCs.
 */
import { Effect } from "effect";
import { attempt, type DeviceUnavailable, type UnitError } from "../errors";
import type { Sp404Client } from "../device/client";
import { parseSmpHeader } from "../formats/smp";
import { cloneBlock, describeBlock, diffBlocks, encodeBlock, isEmpty, parseBlock, sampleBytes, settleTempo, type PadBlock } from "../formats/padblock";
import { diffSettings, planSettings, type ProjectSettings } from "../formats/project";
import { padLabel } from "../formats/pads";
import { GLOBAL_TARGET } from "../protocol/control";
import { decodeBinding, encodeBinding, type Binding } from "../formats/bindings";
import { describeValues, instrumentOf } from "../doomos/instruments";
import { changeInstruments, readInstruments } from "../doomos/unit";
import { padKey, parseKey, smpPath, type ParsedKey } from "./keys";
import type { UnitIO } from "./history";

export interface FxState { effect?: number; on?: boolean; ctrl?: Record<string, number> }
export const FX_TARGETS = { bus1: 1, bus2: 2, bus3: 3, bus4: 4, input: 5 } as const;
export type FxTarget = keyof typeof FX_TARGETS;
/** MIDI CCs for the effect controls (SP-404MKII MIDI implementation chart, via 404Lab knowledge/notes/midi.md). */
export const FX_CC = { switch: 19, effect: 83, ctrl: { 1: 16, 2: 17, 3: 18, 4: 80, 5: 81, 6: 82 } as Record<string, number> };

export interface UnitHost {
  client: Effect.Effect<Sp404Client, DeviceUnavailable>;
  fx: Record<string, FxState>;
  sendCc(channel: number, controller: number, value: number): Effect.Effect<void, UnitError>;
}

const text = (v: unknown) => new TextEncoder().encode(JSON.stringify(v, null, 2) + "\n");
const json = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));

/** Serialised pad: readable fields for diffs, plus the raw block for exact restores. */
export function padDoc(b: PadBlock, channels: number | null): Uint8Array {
  return text({ pad: padLabel(b.pad), ...describeBlock(b, channels), raw: Buffer.from(encodeBlock(settleTempo(b))).toString("hex") });
}

export function padFromDoc(b: Uint8Array): PadBlock {
  return parseBlock(new Uint8Array(Buffer.from(json(b).raw, "hex")));
}

/** 1 or 2, or null if there's no readable sample there. */
export const smpChannels = (client: Sp404Client, path: string): Effect.Effect<number | null> =>
  client.readHead(path, 512).pipe(
    Effect.flatMap((head) => (!head || head.length < 512 ? Effect.succeed(null) : attempt(() => parseSmpHeader(head).channels))),
    Effect.orElseSucceed(() => null),
  );

export function settingsDoc(s: ProjectSettings): Uint8Array {
  return text(s);
}

/** A pad's instrument: readable settings for diffs, plus the raw record for exact restores. */
export function instrumentDoc(i: Binding): Uint8Array {
  return text({ pad: padLabel(i.pad), instrument: instrumentOf(i.type).name, settings: describeValues(i.type, i.settings), raw: Buffer.from(encodeBinding(i)).toString("hex") });
}
const instrumentFromDoc = (b: Uint8Array): Binding => decodeBinding(new Uint8Array(Buffer.from(json(b).raw, "hex")))!;

type Change = { key: string; data: Uint8Array | null };
type FileChange = Change & { k: Extract<ParsedKey, { kind: "file" }> };
type OnPad = { project: number; pad: number };
type PadChange = Change & { k: OnPad };

export class UnitStore implements UnitIO {
  constructor(private host: UnitHost) {}

  read(keys: string[], each: (key: string, data: Uint8Array | null) => Effect.Effect<void, UnitError>): Effect.Effect<void, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* attempt(() => keys.map((key) => ({ key, k: parseKey(key) })));
      const pads = parsed.flatMap(({ key, k }) => (k.kind === "pad" ? [{ key, ...k }] : []));
      // Pads are read in their project, and getting there and back takes the unit two seconds: once for all of them.
      for (const project of new Set(pads.map((p) => p.project))) {
        const client = yield* this.host.client;
        yield* client.inProject(project, Effect.forEach(pads.filter((p) => p.project === project), ({ key, pad }) => Effect.gen(function* () {
          const b = yield* client.readPad(pad);
          yield* each(key, padDoc(b, isEmpty(b) ? null : yield* smpChannels(client, smpPath(project, pad))));
        }), { discard: true }));
      }
      const instruments = new Map<number, Binding[]>();
      for (const { key, k } of parsed) {
        if (k.kind === "pad") continue;
        if (k.kind === "instrument" && !instruments.has(k.project)) instruments.set(k.project, (yield* readInstruments(yield* this.host.client, k.project)).instruments);
        yield* each(key, yield* this.readOne(k, instruments));
      }
    });
  }

  private readOne(k: ParsedKey, instruments: Map<number, Binding[]>): Effect.Effect<Uint8Array | null, UnitError> {
    return Effect.gen({ self: this }, function* () {
      if (k.kind === "fx") return this.host.fx[k.target] ? text(this.host.fx[k.target]) : null;
      const client = yield* this.host.client;
      switch (k.kind) {
        case "file": {
          const st = yield* client.stat(k.path);
          return !st || st.isDir ? null : yield* client.readFile(k.path, 1 << 30);
        }
        case "instrument": {
          const i = instruments.get(k.project)!.find((x) => x.pad === k.pad);
          return i ? instrumentDoc(i) : null;
        }
        case "pad": return null; // read above
        case "project":
          return settingsDoc(yield* client.projectSettings(k.project));
      }
    });
  }

  write(changes: Change[]): Effect.Effect<string[], UnitError> {
    return Effect.gen({ self: this }, function* () {
      const parsed = yield* attempt(() => changes.map((c) => ({ ...c, k: parseKey(c.key) })));
      const of = <K extends ParsedKey["kind"]>(kind: K) => parsed.filter((c): c is Change & { k: Extract<ParsedKey, { kind: K }> } => c.k.kind === kind);
      const onPads = (kind: "pad" | "instrument") => parsed.filter((c) => c.k.kind === kind) as PadChange[];
      const files = of("file"), pads = onPads("pad"), instruments = onPads("instrument"), projects = of("project"), fx = of("fx");
      if (files.length) yield* this.writeFiles(files, new Set(pads.map((p) => p.key)));
      // Pads grouped by project: pad commands act on the current project.
      const warnings: string[] = [];
      for (const project of new Set(pads.map((p) => p.k.project))) warnings.push(...(yield* this.writePads(project, pads.filter((p) => p.k.project === project), files)));
      for (const p of projects) if (p.data) yield* this.writeSettings(p.k.project, p.data);
      // Last: an instrument only links to a pad that has its sample and name.
      for (const project of new Set(instruments.map((i) => i.k.project))) {
        const wanted = new Map(instruments.filter((i) => i.k.project === project).map((i) => [i.k.pad, i.data ? instrumentFromDoc(i.data) : null]));
        yield* changeInstruments(yield* this.host.client, project, wanted);
      }
      for (const f of fx) warnings.push(...(yield* this.writeFx(f.k.target, f.data)));
      return warnings;
    });
  }

  /** Samples whose pad is also being restored are left for writePads (the import sequence). */
  private writeFiles(files: FileChange[], padKeys: Set<string>): Effect.Effect<void, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const direct = files.filter((f) => !(f.k.smpPad !== null && f.k.project !== null && padKeys.has(padKey(f.k.project, f.k.smpPad))));
      if (!direct.length) return;
      const c = yield* this.host.client;
      const current = (yield* c.status()).project + 1;
      const put = (f: FileChange): Effect.Effect<unknown, UnitError> => (f.data ? c.writeFile(f.k.path, f.data) : c.deleteFile(f.k.path));
      // The unit caches the current project's patterns, settings and pictures: reload it around those writes.
      const cached = direct.filter((f) => f.k.project === current && f.k.smpPad === null);
      yield* Effect.forEach(direct.filter((f) => !cached.includes(f)), put, { discard: true });
      if (cached.length) yield* c.withReload(current, Effect.forEach(cached, put, { discard: true }));
    });
  }

  private writePads(project: number, pads: PadChange[], files: FileChange[]): Effect.Effect<string[], UnitError> {
    return Effect.gen({ self: this }, function* () {
      const c = yield* this.host.client;
      const warnings: string[] = [];
      const restore = Effect.fnUntraced(function* (p: PadChange): Effect.fn.Return<void, UnitError> {
        const pad = p.k.pad, path = smpPath(project, pad);
        const smpChange = files.find((f) => f.k.path === path);
        const cur = yield* c.readPad(pad);
        const target = p.data ? yield* attempt(() => padFromDoc(p.data!)) : null;
        if (!target || isEmpty(target)) {
          if (!isEmpty(cur)) yield* c.deletePadSample(pad);
          if (smpChange?.data === null) yield* Effect.ignore(c.deleteFile(path));
          return;
        }
        const smp = smpChange?.data ?? null;
        if (smp || isEmpty(cur) || sampleBytes(cur) !== sampleBytes(target)) {
          const data = smp ?? ((yield* c.stat(path)) ? yield* c.readFile(path, 1 << 30) : null);
          if (!data) { warnings.push(`${padLabel(pad)} in project ${project} wasn't restored: its sample file is gone`); return; }
          yield* c.loadSample(pad, path, data, cloneBlock({ ...target, pad }));
        }
        // The import block covers fields and name; chop points and later fields go by set-parameter.
        const now = yield* c.readPad(pad);
        const ch = (yield* smpChannels(c, path)) ?? 2;
        const d = yield* attempt(() => diffBlocks(now, target, ch));
        if (d.params.length) yield* c.setParams(pad, d.params);
        if (d.name !== undefined) yield* c.setPadName(pad, d.name);
      });
      yield* c.inProject(project, Effect.forEach(pads, restore, { discard: true }));
      return warnings;
    });
  }

  private writeSettings(project: number, data: Uint8Array): Effect.Effect<void, UnitError> {
    return Effect.gen({ self: this }, function* () {
      const target = json(data) as ProjectSettings;
      const c = yield* this.host.client;
      yield* c.inProject(project, Effect.gen(function* () {
        const cur = yield* c.projectSettings(project);
        const plan = yield* attempt(() => planSettings(cur, diffSettings(cur, target)));
        if (plan.params.length) yield* c.setParams(GLOBAL_TARGET, plan.params);
        if (plan.name !== undefined) yield* c.setProjectName(project, plan.name);
      }));
    });
  }

  /** Only values we set before can be put back. */
  private writeFx(name: string, data: Uint8Array | null): Effect.Effect<string[], UnitError> {
    return Effect.gen({ self: this }, function* () {
      const target = (data ? json(data) : {}) as FxState;
      const cur = this.host.fx[name] ?? {};
      const ch = FX_TARGETS[name as FxTarget];
      const unknown: string[] = [];
      if (target.effect !== undefined) yield* this.host.sendCc(ch, FX_CC.effect, target.effect);
      else if (cur.effect !== undefined) unknown.push("effect");
      if (target.on !== undefined) yield* this.host.sendCc(ch, FX_CC.switch, target.on ? 127 : 0);
      else if (cur.on !== undefined) unknown.push("on/off");
      for (const n of Object.keys({ ...cur.ctrl, ...target.ctrl })) {
        if (target.ctrl?.[n] !== undefined) yield* this.host.sendCc(ch, FX_CC.ctrl[n]!, target.ctrl[n]!);
        else unknown.push(`ctrl${n}`);
      }
      if (data) this.host.fx[name] = target;
      else delete this.host.fx[name];
      return unknown.length ? [`${name}: ${unknown.join(", ")} left as is (no known value before 404-agent set them)`] : [];
    });
  }
}
