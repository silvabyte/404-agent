/** Make sounds on the computer and put them on pads, and measure or chop what's there. */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { analyzeSample, detectOnsets, equalChops, transientChops } from "../../analysis/sample";
import { encodeWav, frames as pcmFrames } from "../../audio/pcm";
import type { SynthSpec } from "../../audio/synth";
import { attempt, problem } from "../../errors";
import type { Values } from "../../doomos/instruments";
import { kitNamed, KITS } from "../../doomos/sounds";
import type { Binding } from "../../formats/bindings";
import { blockName, type PadBlock, type PadEdit } from "../../formats/padblock";
import { BANKS, padLabel } from "../../formats/pads";
import type { SampleLoad } from "../../live/session";
import { AUDIO_EXT, describePcm, onCard, safeName, sourceAudio } from "../audio";
import { instrumentLoad, notLinked } from "../instruments";
import { CHANGES, InstrumentSettings, padIndex, PadLabel, PadSettings, Project, READS, Synth } from "../schemas";
import { fail, ok, report, type Kit } from "../tool";

// Settings that make sense for every pad in a kit: not a name, and not points in frames (files differ in length).
const KitSettings = PadSettings.omit({ name: true, start: true, end: true, loopTop: true, chops: true }).strict();

export function soundTools(kit: Kit) {
  const { session, computer, audio, tool } = kit;
  const { changed } = audio;

  tool("make_sound", {
    title: "Make or process a sound (on the computer)",
    description:
      "Make a WAV on the computer: synthesise one, or run a local file through ffmpeg filters (e.g. \"atrim=0:1.5,afade=t=out:st=1.2:d=0.3\"). Put it on a pad with load_sample.",
    inputSchema: z.object({
      name: z.string().min(1).max(64).describe("File name (no extension)"),
      synth: Synth.optional(),
      file: z.string().optional().describe("Audio file to process, local or on the card (SD:...)"),
      filters: z.string().max(2000).optional().describe("ffmpeg -af filter chain"),
    }),
    annotations: READS,
  }, function* (a) {
    const { pcm } = yield* sourceAudio(kit, a);
    const path = join(computer.soundsDir(), `${safeName(a.name)}.wav`);
    yield* attempt(() => writeFileSync(path, encodeWav(pcm)));
    return ok({ path, ...describePcm(pcm) });
  });

  tool("load_sample", {
    title: "Put a sound on a pad",
    description:
      "Put a sound on a pad, replacing what's there: a local audio file, a file on the unit's SD card (SD:IMPORT/...), a synth spec, or a file through ffmpeg filters. Can set a name and pad settings at the same time. Undoable.",
    inputSchema: z.object({
      pad: PadLabel,
      project: Project,
      file: z.string().optional().describe("Local audio file, or one on the card (SD:...)"),
      synth: Synth.optional(),
      filters: z.string().max(2000).optional().describe("ffmpeg -af filter chain applied first"),
      name: z.string().max(23).optional().describe("Pad/sample name (default from the file name)"),
      bpm: z.number().min(40).max(200).optional().describe("The sample's tempo, if it's a loop"),
      settings: PadSettings.optional(),
    }),
    annotations: CHANGES,
  }, function* (a) {
    const proj = yield* kit.project(a.project);
    const { pcm, source } = yield* sourceAudio(kit, a);
    if (pcmFrames(pcm) < 480) return yield* problem("that sound is under 10 ms; the unit rejects very short samples");
    const name = a.name ?? (a.file ? basename(a.file).replace(/\.[^.]+$/, "") : "SYNTH");
    const r = yield* session.loadSample(proj, yield* padIndex(a.pad), pcm, { name: name.slice(0, 23), bpm: a.bpm, edit: a.settings as PadEdit | undefined, source });
    const { change, ...rest } = r;
    return ok({ ...rest, ...changed(change) });
  });

  tool("load_kit", {
    title: "Put several sounds on pads",
    description:
      "Load several sounds onto pads as one change (one undo puts them all back). Give one of: pads (each a DOOM OS instrument, an audio file or a synth spec, in any mix), a DOOM OS kit by name, a folder of audio files (sorted by name), or a bank to copy from another project, instruments and all. The last three go onto pads from startPad on. " +
      "Files and folders can be on the computer or on the unit's SD card (SD:IMPORT/...). find_sounds finds instruments, kits and samples. Fine-tune pads afterwards with set_pad and set_instrument.",
    inputSchema: z.object({
      project: Project,
      pads: z.array(z.object({
        pad: PadLabel,
        instrument: z.string().max(64).optional().describe("DOOM OS instrument or sound, like FM, wave bass or 808 kick"),
        instrumentSettings: InstrumentSettings.optional(),
        file: z.string().optional(),
        synth: Synth.optional(),
        name: z.string().max(23).optional(),
        bpm: z.number().min(40).max(200).optional(),
      })).max(160).optional(),
      folder: z.string().optional().describe("Or: a folder of audio files, local or on the card (SD:...)"),
      kit: z.string().max(64).optional().describe(`Or: a DOOM OS kit made of instruments: ${KITS.map((k) => k.name).join(", ")}`),
      copyFrom: z.object({ project: z.number().int().min(1).max(16), bank: z.enum(BANKS.split("") as [string, ...string[]]) }).optional().describe("Or: a bank to copy, like a kit the person loaded in DOOM OS"),
      startPad: PadLabel.optional().describe("With folder, kit or copyFrom: the first pad, default A1"),
      settings: KitSettings.optional().describe("Settings for every pad"),
    }),
    annotations: CHANGES,
  }, function* (a, ctx) {
    const proj = yield* kit.project(a.project);
    type Item = { pad: string; instrument?: string; instrumentSettings?: Values; copy?: { project: number; pad: number; block: PadBlock; on?: Binding }; file?: string; synth?: SynthSpec; name?: string; bpm?: number };
    let list: Item[];
    if (a.pads?.length) list = a.pads as Item[];
    else if (a.kit) {
      const found = kitNamed(a.kit), first = yield* padIndex(a.startPad ?? "A1");
      if (!found) return fail(`no kit called "${a.kit}". There's ${KITS.map((k) => k.name).join(", ")}. A kit the person loaded in DOOM OS can be copied with copyFrom`);
      if (first + found.sounds.length > 160) return fail(`${found.sounds.length} sounds from ${padLabel(first)} would run past J16`);
      list = found.sounds.map((instrument, i) => ({ pad: padLabel(first + i), instrument }));
    } else if (a.copyFrom) {
      const { project, bank } = a.copyFrom, from = BANKS.indexOf(bank) * 16, first = yield* padIndex(a.startPad ?? "A1");
      if (first % 16) return fail("startPad has to be a bank's first pad with copyFrom, like B1");
      const pads = Array.from({ length: 16 }, (_, i) => from + i);
      const blocks = yield* session.padBlocks(project, pads), on = yield* session.instrumentsOn(project, pads);
      if (!blocks.size) return fail(`bank ${bank} of project ${project} is empty`);
      list = [...blocks].map(([pad, block]) => ({ pad: padLabel(first + pad - from), name: blockName(block), copy: { project, pad, block, on: on.get(pad) } }));
    }
    else if (a.folder) {
      const card = onCard(a.folder), folder = card ? a.folder.replace(/\/+$/, "") : yield* computer.files.read(a.folder);
      const client = card ? yield* session.requireClient() : null;
      if (client ? !(yield* client.stat(folder))?.isDir : !existsSync(folder)) return fail(`no such folder: ${a.folder}`);
      const names = client ? (yield* client.listDir(folder)).filter((e) => !e.isDir).map((e) => e.name) : yield* attempt(() => readdirSync(folder));
      const found = names.filter((f) => AUDIO_EXT.test(f) && !f.startsWith("._")).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
      if (!found.length) return fail(`no audio files in ${a.folder}`);
      const first = yield* padIndex(a.startPad ?? "A1");
      if (first + found.length > 160) return fail(`${found.length} files from ${padLabel(first)} would run past J16. Pick some with pads`);
      list = found.map((f, i) => ({ pad: padLabel(first + i), file: `${folder}/${f}` }));
    } else return fail("give pads, kit, folder or copyFrom");
    // Check pads before decoding any audio.
    const seen = new Set<number>();
    for (const it of list) {
      const i = yield* padIndex(it.pad);
      if (seen.has(i)) return fail(`pad ${padLabel(i)} is listed twice`);
      seen.add(i);
    }
    const items: SampleLoad[] = [];
    for (const it of list) {
      // Reading from the card takes a second or two for each.
      yield* report(ctx, items.length, list.length, `reading ${it.file ? basename(it.file) : it.pad}`);
      if (it.instrument) {
        items.push(yield* instrumentLoad({ pad: yield* padIndex(it.pad), instrument: it.instrument, settings: it.instrumentSettings, name: it.name, edit: a.settings as PadEdit | undefined }));
        continue;
      }
      if (it.copy) {
        const { project, pad, block, on } = it.copy;
        items.push({ pad: yield* padIndex(it.pad), pcm: yield* audio.read(project, padLabel(pad)), name: it.name!, like: block, edit: a.settings as PadEdit | undefined, source: `${padLabel(pad)} of project ${project}`, ...(on ? { instrument: { type: on.type, settings: on.settings } } : {}) });
        continue;
      }
      const { pcm, source } = yield* sourceAudio(kit, it);
      if (pcmFrames(pcm) < 480) return yield* problem(`${it.pad.toUpperCase()}: that sound is under 10 ms; the unit rejects very short samples`);
      const name = it.name ?? (it.file ? basename(it.file).replace(/\.[^.]+$/, "") : "SYNTH");
      items.push({ pad: yield* padIndex(it.pad), pcm, name: name.slice(0, 23), bpm: it.bpm, edit: a.settings as PadEdit | undefined, source });
    }
    const r = yield* session.loadSamples(proj, items);
    const missed = r.pads.filter((p) => p.linked === false).map((p) => p.pad);
    return ok({ project: proj, loaded: r.pads.map((p) => `${p.pad} ${(p.settings as { name?: string }).name ?? ""} (${p.seconds} s)`), ...(missed.length ? { problem: notLinked(missed) } : {}), ...changed(r.change) });
  });

  tool("export_sample", {
    title: "Copy a pad's sound to the computer",
    description: "Copy a pad's sound to the computer as a WAV.",
    inputSchema: z.object({ pad: PadLabel, project: Project, name: z.string().max(64).optional() }),
    annotations: READS,
  }, function* ({ pad, project, name }) {
    const proj = yield* kit.project(project);
    const pcm = yield* audio.read(proj, pad);
    const out = join(computer.soundsDir(), `${safeName(name ?? `P${proj}-${pad.toUpperCase()}-${(yield* session.view.padNames([yield* padIndex(pad)], proj))[yield* padIndex(pad)] || "pad"}`)}.wav`);
    yield* attempt(() => writeFileSync(out, encodeWav(pcm)));
    return ok({ path: out, ...describePcm(pcm) });
  });

  tool("analyze_sample", {
    title: "Measure a sample",
    description:
      "Measure a pad's sample (or a local audio file): length, peak and RMS level, silence at the ends, the first 32 transients (as [frame, peak dB]; 48000 frames a second), and a tempo guess for loops. Reads only.",
    inputSchema: z.object({ pad: PadLabel.optional(), project: Project, file: z.string().optional().describe("Or: a local audio file") }),
    annotations: READS,
  }, function* ({ pad, project, file }) {
    if (!pad && !file) return fail("give pad or file");
    const pcm = pad ? yield* audio.read(yield* kit.project(project), pad) : (yield* sourceAudio(kit, { file })).pcm;
    const { onsets, ...report } = analyzeSample(pcm);
    return ok({ ...report, onsets: onsets.map((o) => [o.frame, o.peakDb]) });
  });

  tool("chop_pad", {
    title: "Chop a pad's sample",
    description:
      "Set a pad's chop points: equal slices, or each cut snapped to the loudest transient near its even division. Works between the pad's start and end points. Undoable.",
    inputSchema: z.object({
      pad: PadLabel,
      slices: z.number().int().min(2).max(16).describe("How many slices"),
      mode: z.enum(["transients", "equal"]).optional().describe("Default transients"),
      project: Project,
    }),
    annotations: CHANGES,
  }, function* ({ pad, slices, mode, project }) {
    const proj = yield* kit.project(project);
    const settings = (yield* session.readPad(proj, yield* padIndex(pad))) as { empty?: boolean; start?: number; end?: number };
    if (settings.empty) return fail(`pad ${pad.toUpperCase()} is empty`);
    const pcm = yield* audio.read(proj, pad);
    const start = settings.start ?? 0;
    const end = settings.end || pcmFrames(pcm);
    if (end - start < slices * 480) return fail(`the pad plays only ${end - start} frames; that's too short for ${slices} slices`);
    const how = mode ?? "transients";
    const chop = how === "equal" ? { points: equalChops(start, end, slices), filled: 0 } : transientChops(detectOnsets(pcm), start, end, slices);
    const r = yield* session.editPad(proj, yield* padIndex(pad), { chops: chop.points });
    return ok({
      pad: pad.toUpperCase(),
      project: proj,
      mode: how,
      chops: chop.points,
      seconds: chop.points.map((f) => Math.round((f / 48000) * 1000) / 1000),
      ...(chop.filled ? { note: `${chop.filled} of ${slices - 1} cuts had no transient nearby and sit on even divisions` } : {}),
      ...changed(r.change),
    });
  });
}
