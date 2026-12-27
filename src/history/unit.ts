/**
 * Reads and writes history keys on a real (or simulated) unit. This is where "put this
 * state back" turns into protocol: file writes (with a project reload where the unit
 * caches files), pad imports and set-parameters, project set-parameters, and MIDI CCs.
 */
import type { Sp404Client } from "../device/client";
import { parseSmpHeader } from "../formats/smp";
import { cloneBlock, describeBlock, diffBlocks, encodeBlock, isEmpty, parseBlock, sampleBytes, type PadBlock } from "../formats/padblock";
import { diffSettings, planSettings, type ProjectSettings } from "../formats/project";
import { padLabel } from "../formats/pads";
import { GLOBAL_TARGET } from "../protocol/control";
import { fileKey, padKey, parseKey, smpPath } from "./keys";
import type { UnitIO } from "./history";

export interface FxState { effect?: number; on?: boolean; ctrl?: Record<string, number> }
export const FX_TARGETS = { bus1: 1, bus2: 2, bus3: 3, bus4: 4, input: 5 } as const;
export type FxTarget = keyof typeof FX_TARGETS;
/** MIDI CCs for the effect controls (SP-404MKII MIDI implementation chart, via 404Lab knowledge/notes/midi.md). */
export const FX_CC = { switch: 19, effect: 83, ctrl: { 1: 16, 2: 17, 3: 18, 4: 80, 5: 81, 6: 82 } as Record<string, number> };

export interface UnitHost {
  requireClient(): Sp404Client;
  /** Called whenever a pad is read from the unit, so callers can keep live names current. */
  onPad?(project: number, block: PadBlock): void;
  fx: Record<string, FxState>;
  sendCc(channel: number, controller: number, value: number): Promise<void>;
}

const text = (v: unknown) => new TextEncoder().encode(JSON.stringify(v, null, 2) + "\n");
const json = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));

/** Serialised pad: readable fields for diffs, plus the raw block for exact restores. */
export function padDoc(b: PadBlock, channels: number | null): Uint8Array {
  return text({ pad: padLabel(b.pad), ...describeBlock(b, channels), raw: Buffer.from(encodeBlock(b)).toString("hex") });
}

export function padFromDoc(b: Uint8Array): PadBlock {
  return parseBlock(new Uint8Array(Buffer.from(json(b).raw, "hex")));
}

export async function smpChannels(client: Sp404Client, path: string): Promise<number | null> {
  const head = await client.readHead(path, 512).catch(() => null);
  if (!head || head.length < 512) return null;
  try { return parseSmpHeader(head).channels; } catch { return null; }
}

export function settingsDoc(s: ProjectSettings): Uint8Array {
  return text(s);
}

export class UnitStore implements UnitIO {
  constructor(private host: UnitHost) {}

  async read(key: string): Promise<Uint8Array | null> {
    const k = parseKey(key);
    if (k.kind === "fx") return this.host.fx[k.target] ? text(this.host.fx[k.target]) : null;
    const client = this.host.requireClient();
    switch (k.kind) {
      case "file": {
        const st = await client.stat(k.path);
        if (!st || st.isDir) return null;
        return client.readFile(k.path, 1 << 30);
      }
      case "pad": {
        const b = await client.inProject(k.project, () => client.readPad(k.pad));
        this.host.onPad?.(k.project, b);
        return padDoc(b, isEmpty(b) ? null : await smpChannels(client, smpPath(k.project, k.pad)));
      }
      case "project":
        return settingsDoc(await client.projectSettings(k.project));
    }
  }

  async write(changes: Array<{ key: string; data: Uint8Array | null }>): Promise<string[]> {
    const warnings: string[] = [];
    const client = () => this.host.requireClient();
    const parsed = changes.map((c) => ({ ...c, k: parseKey(c.key) }));
    const padKeys = new Set(parsed.filter((c) => c.k.kind === "pad").map((c) => c.key));

    // 1. Files. Samples whose pad is also being restored are written by the pad step (the import sequence).
    const files = parsed.filter((c): c is typeof c & { k: { kind: "file" } } => c.k.kind === "file");
    const direct = files.filter((f) => !(f.k.smpPad !== null && f.k.project !== null && padKeys.has(padKey(f.k.project, f.k.smpPad))));
    if (direct.length) {
      const c = client();
      const current = (await c.status()).project + 1;
      const put = async (f: (typeof direct)[number]) => { if (f.data) await c.writeFile(f.k.path, f.data); else await c.deleteFile(f.k.path); };
      // The unit caches the current project's patterns, settings and pictures: reload it around those writes.
      const cached = direct.filter((f) => f.k.project === current && f.k.smpPad === null);
      for (const f of direct.filter((f) => !cached.includes(f))) await put(f);
      if (cached.length) await c.withReload(current, async () => { for (const f of cached) await put(f); });
    }

    // 2. Pads, grouped by project (pad commands act on the current project).
    const pads = parsed.filter((c): c is typeof c & { k: { kind: "pad" } } => c.k.kind === "pad");
    for (const project of new Set(pads.map((p) => p.k.project))) {
      const c = client();
      await c.inProject(project, async () => {
        for (const p of pads.filter((x) => x.k.project === project)) {
          const pad = p.k.pad;
          const path = smpPath(project, pad);
          const smpChange = files.find((f) => f.k.path === path);
          const cur = await c.readPad(pad);
          const target = p.data ? padFromDoc(p.data) : null;
          if (!target || isEmpty(target)) {
            if (!isEmpty(cur)) await c.deletePadSample(pad);
            if (smpChange?.data === null) await c.deleteFile(path).catch(() => false);
            continue;
          }
          const smp = smpChange?.data ?? null;
          if (smp || isEmpty(cur) || sampleBytes(cur) !== sampleBytes(target)) {
            const data = smp ?? (await c.stat(path) ? await c.readFile(path, 1 << 30) : null);
            if (!data) { warnings.push(`${padLabel(pad)} in project ${project}: its sample file is gone, so the pad can't be restored`); continue; }
            await c.loadSample(pad, path, data, cloneBlock({ ...target, pad }));
          }
          // The import block covers fields and name; chop points and later fields go by set-parameter.
          const now = await c.readPad(pad);
          const ch = (await smpChannels(c, path)) ?? 2;
          const d = diffBlocks(now, target, ch);
          if (d.params.length) await c.setParams(pad, d.params);
          if (d.name !== undefined) await c.setPadName(pad, d.name);
        }
      });
    }

    // 3. Project settings.
    for (const p of parsed.filter((c): c is typeof c & { k: { kind: "project" } } => c.k.kind === "project")) {
      if (!p.data) continue;
      const target = json(p.data) as ProjectSettings;
      const c = client();
      await c.inProject(p.k.project, async () => {
        const cur = await c.projectSettings(p.k.project);
        const plan = planSettings(cur, diffSettings(cur, target));
        if (plan.params.length) await c.setParams(GLOBAL_TARGET, plan.params);
        if (plan.name !== undefined) await c.setProjectName(p.k.project, plan.name);
      });
    }

    // 4. Effects: only values we set before can be put back.
    for (const f of parsed.filter((c): c is typeof c & { k: { kind: "fx" } } => c.k.kind === "fx")) {
      const target = (f.data ? json(f.data) : {}) as FxState;
      const cur = this.host.fx[f.k.target] ?? {};
      const ch = FX_TARGETS[f.k.target as FxTarget];
      const unknown: string[] = [];
      if (target.effect !== undefined) await this.host.sendCc(ch, FX_CC.effect, target.effect);
      else if (cur.effect !== undefined) unknown.push("effect");
      if (target.on !== undefined) await this.host.sendCc(ch, FX_CC.switch, target.on ? 127 : 0);
      else if (cur.on !== undefined) unknown.push("on/off");
      for (const n of Object.keys({ ...cur.ctrl, ...target.ctrl })) {
        if (target.ctrl?.[n] !== undefined) await this.host.sendCc(ch, FX_CC.ctrl[n]!, target.ctrl[n]!);
        else unknown.push(`ctrl${n}`);
      }
      if (unknown.length) warnings.push(`${f.k.target}: ${unknown.join(", ")} had no known value before 404-agent set them (the unit can't be asked), so they were left as they are`);
      if (f.data) this.host.fx[f.k.target] = target;
      else delete this.host.fx[f.k.target];
    }
    return warnings;
  }
}

export { fileKey };
