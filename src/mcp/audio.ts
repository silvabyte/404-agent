/** Audio for the tools: from local files and synth specs, and from the unit's pads. */
import { existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { decodeAudio, encodeWav, ffmpegToWav, frames as pcmFrames, parseWav, peakDb, smpToPcm, type Pcm } from "../audio/pcm";
import { renderSynth, type SynthSpec } from "../audio/synth";
import { attempt, problem, type UnitError } from "../errors";
import type { ChangeInfo } from "../history/history";
import { smpPath } from "../history/keys";
import type { LiveSession } from "../live/session";
import { padIndex } from "./schemas";
import type { Computer } from "./tool";

export const safeName = (n: string) => basename(n).replace(/[^\w.-]+/g, "_").replace(/\.wav$/i, "") || "sound";
export const describePcm = (p: Pcm) => ({ seconds: Math.round((pcmFrames(p) / p.rate) * 1000) / 1000, channels: p.channels, rate: p.rate, peakDb: peakDb(p) });

const filtered = (file: string, filters: string) => Effect.flatMap(ffmpegToWav(file, ["-af", filters, "-ar", "48000"]), (wav) => attempt(() => parseWav(wav)));

let made = 0;
/** Run a synthesised sound through ffmpeg filters, by way of a file that's gone afterwards. */
const filteredSynth = (computer: Computer["Service"], pcm: Pcm, filters: string) => Effect.acquireUseRelease(
  attempt(() => {
    const tmp = join(computer.soundsDir(), `.synth-${process.pid}-${Date.now()}-${++made}.wav`);
    writeFileSync(tmp, encodeWav(pcm));
    return tmp;
  }),
  (tmp) => filtered(tmp, filters),
  (tmp) => Effect.promise(() => Bun.file(tmp).delete().catch(() => {})),
);

export const AUDIO_EXT = /\.(wav|wave|aif|aiff|flac|mp3|ogg|m4a|aac|opus)$/i;
/** SD:... is on the unit's card. Any other path is on the computer. */
export const onCard = (path: string) => /^SD:/i.test(path);

/** Use a sound from the card as a local file, which is gone afterwards. */
const fromCard = <A, E>({ session, computer }: Sources, path: string, use: (file: string) => Effect.Effect<A, E>) => Effect.gen(function* () {
  yield* session.ensure();
  const bytes = yield* (yield* session.requireClient()).readFile(path);
  return yield* Effect.acquireUseRelease(
    attempt(() => {
      const tmp = join(computer.soundsDir(), `.card-${process.pid}-${Date.now()}-${++made}${AUDIO_EXT.exec(path)?.[0].toLowerCase() ?? ""}`);
      writeFileSync(tmp, bytes);
      return tmp;
    }),
    use,
    (tmp) => Effect.promise(() => Bun.file(tmp).delete().catch(() => {})),
  );
});

const decode = (file: string, filters?: string) => Effect.gen(function* () {
  const pcm = filters ? yield* filtered(file, filters) : yield* decodeAudio(file);
  return pcm.channels > 2 ? yield* decodeAudio(file) : pcm;
});

type Sources = { computer: Computer["Service"]; session: LiveSession };

/** Audio from a file (on the computer or the unit's card), a synth spec, or a file run through ffmpeg filters. */
export const sourceAudio = Effect.fnUntraced(function* (from: Sources, a: { file?: string; synth?: SynthSpec; filters?: string }): Effect.fn.Return<{ pcm: Pcm; source: string }, UnitError> {
  const { computer } = from;
  if (a.filters) yield* computer.files.filters(a.filters);
  if (a.synth) {
    const spec = a.synth;
    const pcm = yield* attempt(() => renderSynth(spec));
    return { pcm: a.filters ? yield* filteredSynth(computer, pcm, a.filters) : pcm, source: "a synthesised sound" };
  }
  if (!a.file) return yield* problem("give file or synth");
  if (onCard(a.file)) return { pcm: yield* fromCard(from, a.file, (file) => decode(file, a.filters)), source: basename(a.file) };
  const file = yield* computer.files.read(a.file);
  if (!existsSync(file)) return yield* problem(`no such local file: ${a.file}`);
  return { pcm: yield* decode(file, a.filters), source: basename(a.file) };
});

const HEAD = 1 << 16;

/**
 * Pads' audio, read from the unit. Samples come over serial at ~90 KB/s, so a 2 MB loop takes ~20 s. This keeps the
 * last few, checked against the file's size and its first 64 KB (a hand edit on the unit changes one or the other).
 */
export class PadAudio {
  private cache = new Map<string, { size: number; head: number | bigint; pcm: Pcm }>();

  constructor(private session: LiveSession) {}

  forget(): void { this.cache.clear(); }

  /** What a change tool says about its change. Drops kept audio if files on the unit changed (pad settings alone don't). */
  changed = (c: ChangeInfo) => {
    if ([...c.changed, ...c.drift].some((k) => k.startsWith("files/"))) this.forget();
    return {
      change: `#${c.id} (commit ${c.commit}; undo with undo)`,
      ...(c.drift.length ? { changedOnUnitBefore: c.drift } : {}),
    };
  };

  read(proj: number, pad: string): Effect.Effect<Pcm, UnitError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.session.ensure();
      const c = yield* this.session.requireClient();
      const path = smpPath(proj, yield* padIndex(pad));
      const st = yield* c.stat(path);
      if (!st) return yield* problem(`pad ${pad.toUpperCase()} in project ${proj} has no sample`);
      const whole = Effect.flatMap(Effect.suspend(() => c.readFile(path, 1 << 30)), (b) => attempt(() => smpToPcm(b)));
      if (st.size <= HEAD * 2) return yield* whole;
      const head = Bun.hash((yield* c.readHead(path, HEAD)) ?? new Uint8Array());
      const hit = this.cache.get(path);
      const pcm = hit && hit.size === st.size && hit.head === head ? hit.pcm : yield* whole;
      // Put last: the oldest go first.
      this.cache.delete(path);
      this.cache.set(path, { size: st.size, head, pcm });
      while (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!);
      return pcm;
    });
  }
}
