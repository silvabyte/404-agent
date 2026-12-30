/** What can go wrong, as typed errors. Each carries the words the agent or person reads. */
import { Data, Effect } from "effect";

/** Something the caller can read and fix: a bad pad label, a missing file, a git or ffmpeg failure. */
export class Problem extends Data.TaggedError("Problem")<{ readonly message: string }> {}

/** A firmware or bootloader path. Never written, whoever asks. */
export class WriteRefused extends Data.TaggedError("WriteRefused")<{ readonly message: string }> {}

/** The unit answered with an error, or not at all. */
export class DeviceError extends Data.TaggedError("DeviceError")<{ readonly message: string }> {}

/** There's no unit to talk to. */
export class DeviceUnavailable extends Data.TaggedError("DeviceUnavailable")<{ readonly message: string }> {}

/** Everything a command to the unit can fail with. */
export type UnitError = Problem | WriteRefused | DeviceError | DeviceUnavailable;

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const known = (e: unknown): Problem | WriteRefused => (e instanceof WriteRefused || e instanceof Problem ? e : new Problem({ message: messageOf(e) }));

/** Run plain code that throws (the formats, node:fs). What it throws becomes a typed error with the same message. */
export const attempt = <A>(f: () => A): Effect.Effect<A, Problem | WriteRefused> => Effect.try({ try: f, catch: known });

export const problem = (message: string) => Effect.fail(new Problem({ message }));
