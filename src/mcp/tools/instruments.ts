/** DOOM OS's instruments: what there is, and putting them on pads. */
import { z } from "zod";
import { describeInstrument, describeInstrumentOn, instrumentOf, INSTRUMENTS, withValues } from "../../doomos/instruments";
import { KITS, pickSound, soundsOf } from "../../doomos/sounds";
import { standIn } from "../../doomos/stand-in";
import { attempt, problem } from "../../errors";
import { padLabel } from "../../formats/pads";
import type { PadEdit } from "../../formats/padblock";
import { instrumentLoad, notLinked } from "../instruments";
import { CHANGES, InstrumentSettings, padIndex, PadLabel, PadSettings, Project, READS } from "../schemas";
import { fail, ok, type Kit } from "../tool";

export function instrumentTools(kit: Kit) {
  const { session, tool } = kit;
  const { changed } = kit.audio;

  tool("list_instruments", {
    title: "DOOM OS instruments",
    description: "DOOM OS's 20 instruments, and the sounds and kits to start from. With a name: all its settings, what they do and their ranges.",
    inputSchema: z.object({ instrument: z.string().max(64).optional().describe('An instrument or sound, like "FM", "wave synth" or "808 kick"') }),
    annotations: READS,
  }, function* ({ instrument }) {
    if (instrument) {
      const { instrument: i } = yield* attempt(() => pickSound(instrument));
      return ok({ ...describeInstrument(i), sounds: soundsOf(i.type).map((s) => ({ name: s.name, part: s.role, tags: s.tags, settings: s.values })) });
    }
    return ok({
      instruments: INSTRUMENTS.map((i) => ({ name: i.name, what: i.what, sounds: soundsOf(i.type).map((s) => s.name) })),
      kits: KITS.map((k) => ({ kit: k.name, what: k.what })),
    });
  });

  tool("load_instrument", {
    title: "Put a DOOM OS instrument on a pad",
    description:
      "Put a DOOM OS instrument on a pad, replacing what's there: by its name (FM, wave synth, 808 kick) or a sound's (fm bell, acid bass, warm pad), with any settings changed. " +
      "It then plays live, like one loaded in DOOM OS, and the person can edit it there. For several pads, use load_kit. Needs DOOM OS. Undoable.",
    inputSchema: z.object({
      pad: PadLabel,
      instrument: z.string().min(1).max(64).describe("Instrument or sound. list_instruments has them all"),
      settings: InstrumentSettings.optional().describe('Settings to change, in the units list_instruments gives, like {"decay": 400, "octave": 3}'),
      name: z.string().max(23).optional().describe("Pad name, default the sound's"),
      padSettings: PadSettings.optional().describe("Pad settings, like level or busFx"),
      project: Project,
    }),
    annotations: CHANGES,
  }, function* (a) {
    const proj = yield* kit.project(a.project);
    const load = yield* instrumentLoad({ ...a, pad: yield* padIndex(a.pad), edit: a.padSettings as PadEdit | undefined });
    const { change, linked, settings: pad, ...rest } = yield* session.loadSample(proj, load.pad, load.pcm, load);
    return ok({ ...rest, instrument: describeInstrumentOn(load.instrument!), padSettings: pad, linked, ...(linked ? {} : { problem: notLinked([rest.pad]) }), ...changed(change) });
  });

  tool("set_instrument", {
    title: "Change a DOOM OS instrument's settings",
    description: "Change settings of the DOOM OS instrument on a pad (only the ones you give), like decay, octave or cutoff. read_pad shows them, list_instruments explains them. Undoable.",
    inputSchema: z.object({ pad: PadLabel, settings: InstrumentSettings, project: Project }),
    annotations: CHANGES,
  }, function* ({ pad, settings, project }) {
    const proj = yield* kit.project(project), index = yield* padIndex(pad);
    const now = (yield* session.instrumentsOn(proj, [index])).get(index);
    if (!now) return yield* problem(`pad ${padLabel(index)} in project ${proj} has no DOOM OS instrument. Put one on it with load_instrument`);
    const instrument = { type: now.type, settings: yield* attempt(() => withValues(now.type, now.settings, settings)) };
    const [name] = (yield* session.view.padNames([index], proj)).slice(index);
    const { change, linked, ...rest } = yield* session.loadSample(proj, index, yield* attempt(() => standIn(instrument)), { name: name || instrumentOf(now.type).name, instrument, source: "new settings" });
    return ok({ pad: rest.pad, project: proj, instrument: describeInstrumentOn(instrument), linked, ...(linked ? {} : { problem: notLinked([rest.pad]) }), ...changed(change) });
  });
}
