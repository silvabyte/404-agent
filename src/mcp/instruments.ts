/** DOOM OS instruments, as the tools put them on pads. */
import { Effect } from "effect";
import { withValues, type Values } from "../doomos/instruments";
import { pickSound, storedSettings } from "../doomos/sounds";
import { standIn } from "../doomos/stand-in";
import { attempt, type UnitError } from "../errors";
import type { PadEdit } from "../formats/padblock";
import type { SampleLoad } from "../live/session";

/** An instrument or sound by name, with settings changed, ready to load. */
export const instrumentLoad = (a: { pad: number; instrument: string; settings?: Values; name?: string; edit?: PadEdit }): Effect.Effect<SampleLoad, UnitError> => attempt(() => {
  const { sound } = pickSound(a.instrument);
  const instrument = { type: sound.type, settings: withValues(sound.type, storedSettings(sound), a.settings ?? {}) };
  return { pad: a.pad, pcm: standIn(instrument), name: (a.name ?? sound.name.toUpperCase()).slice(0, 23), edit: a.edit, source: sound.name, instrument };
});

export const notLinked = (pads: string[]) => `DOOM OS didn't take the instrument on ${pads.join(", ")}, so ${pads.length > 1 ? "those pads have" : "the pad has"} a plain stand-in sound. Is DOOM OS on the 404? If it is, open the project on the unit and look at the pad with read_pad`;
