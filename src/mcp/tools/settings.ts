/** Project settings and effects. */
import { z } from "zod";
import { attempt } from "../../errors";
import { ctrlNames, EFFECTS, effectName, effectNumber } from "../../formats/effects";
import { FX_TARGETS, type FxTarget } from "../../history/unit";
import { briefSettings } from "../brief";
import { Bank, CHANGES, Project, READS } from "../schemas";
import { json, ok, type Kit } from "../tool";

const FxTargetEnum = z.enum(Object.keys(FX_TARGETS) as [FxTarget, ...FxTarget[]]);
/** An effect state with names: what's on, and what CTRL 1-3 do on it. */
const describeFx = (target: FxTarget, st: { effect?: number; on?: boolean; ctrl?: Record<string, number> }) => {
  const name = st.effect === undefined ? undefined : effectName(target, st.effect);
  const knobs = ctrlNames(name);
  return {
    ...(st.effect !== undefined ? { effect: name ?? st.effect, effectNumber: st.effect } : {}),
    ...(st.on !== undefined ? { on: st.on } : {}),
    ...(st.ctrl ? { ctrl: Object.fromEntries(Object.entries(st.ctrl).map(([k, v]) => [knobs?.[Number(k) - 1] ? `${k} ${knobs[Number(k) - 1]}` : k, v])) } : {}),
  };
};

export function settingsTools(kit: Kit) {
  const { session, tool } = kit;
  const { changed } = kit.audio;

  tool("set_project", {
    title: "Change project settings",
    description: "Change tempo, tempo select, per-bank tempo/volume/protect, or the project name. To set the tempo they hear, use tempoHeard: projects can follow a tempo per bank. Undoable.",
    inputSchema: z.object({
      project: Project,
      tempoHeard: z.number().min(40).max(200).optional().describe("Set the tempo that's playing, in one step: the project's, and the selected bank's too if the project follows bank tempos"),
      tempo: z.number().min(40).max(200).optional(),
      tempoSelect: z.enum(["project", "bank"]).optional(),
      banks: z.array(z.object({
        bank: Bank,
        tempo: z.number().min(40).max(200).optional(),
        volume: z.number().int().min(0).max(127).optional(),
        protect: z.boolean().optional(),
      })).max(10).optional(),
      name: z.string().max(32).optional(),
    }),
    annotations: CHANGES,
  }, function* ({ project, ...edit }) {
    const r = yield* session.editProject(yield* kit.project(project), edit);
    return ok({ tempoNow: r.tempoNow, settings: briefSettings(r.settings), ...changed(r.change) });
  });

  tool("list_effects", {
    title: "List effects",
    description: "The effects each target (bus1-4, input) can run, by name and number, and for one target also what CTRL 1-3 do on each. set_effect takes the names.",
    inputSchema: z.object({ target: FxTargetEnum.optional().describe("Default: all targets") }),
    annotations: READS,
  }, function* ({ target }) {
    const groups: Array<[string, FxTarget]> = target ? [[target, target]] : [["bus1, bus2", "bus1"], ["bus3, bus4", "bus3"], ["input", "input"]];
    const lines = groups.flatMap(([label, t]) => [
      `${label}:`,
      ...(target ? [] : [EFFECTS[t].map((n, i) => `${i} ${n}`).join(", ")]),
      ...(target ? EFFECTS[t].map((n, i) => `  ${i} ${n}${ctrlNames(n) ? ` (CTRL 1-3: ${ctrlNames(n)!.join(", ")})` : ""}`) : []),
    ]);
    const known = (target ? [target] : (Object.keys(FX_TARGETS) as FxTarget[])).filter((t) => session.fx[t]).map((t) => ({ target: t, ...describeFx(t, session.fx[t]!) }));
    return ok(lines.join("\n") + "\n\nOn bus1/bus2, Direct FX1-5 are the effects assigned to the unit's five effect buttons. CTRL 4-6 have no published names.",
      ...(known.length ? [`Set through this server so far: ${json(known)}`] : []));
  });

  tool("set_effect", {
    title: "Control an effect",
    description:
      "Set an effect on bus1-4 or input: which effect (by name, e.g. \"SX Reverb\", or number), on/off, and CTRL 1-6 (0-127). See list_effects. Undo restores only values set through this server.",
    inputSchema: z.object({
      target: FxTargetEnum,
      // Name or number in one string field: a union would put anyOf in the schema, which some providers reject.
      effect: z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.string().max(32)).optional().describe('Effect name or number, e.g. "Reverb", "Lo-fi", "off" or 22'),
      on: z.boolean().optional().describe("Effect switch"),
      // Explicit keys rather than a record: some model providers reject propertyNames in tool schemas.
      ctrl: z.object(Object.fromEntries(["1", "2", "3", "4", "5", "6"].map((k) => [k, z.number().int().min(0).max(127).optional()]))).optional().describe('CTRL 1-6, e.g. {"1": 100, "3": 20}'),
    }),
    annotations: CHANGES,
  }, function* ({ target, effect, on, ctrl }) {
    const number = effect === undefined ? undefined : yield* attempt(() => effectNumber(target, effect));
    const r = yield* session.setEffect(target, { effect: number, on, ctrl: ctrl as Record<string, number> | undefined });
    return ok({ target, midiChannel: r.midiChannel, now: describeFx(target, r.known), ...changed(r.change) });
  });
}
