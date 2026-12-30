/** See and measure: status, the live timeline, and what the person just played. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { heard } from "../../analysis/hearing";
import { encodeWav } from "../../audio/pcm";
import { attempt } from "../../errors";
import type { LiveEventType } from "../../live/events";
import { stamp } from "../../live/session";
import { safeName } from "../audio";
import { describePattern, hear, resolvePattern } from "../playing";
import { Hits, Listen, PatternSource, PLAYS, READS } from "../schemas";
import { ok, waitAWhile, type Kit } from "../tool";

const EVENT_TYPES = ["pad", "midi", "transport", "selection", "changed", "agent", "device-error", "connection"] as const;

export function listenTools(kit: Kit) {
  const { session, tool } = kit;

  tool("status", {
    title: "Unit status",
    description: "What's connected, firmware mode, current project/bank/pad, the tempo they hear (tempoNow), what was last changed by hand on the unit, undo/redo depth, what's playing, and the event cursor.",
    inputSchema: z.object({}),
    annotations: READS,
  }, function* () { return ok(yield* session.status()); });

  tool("events", {
    title: "Live events",
    description:
      "Live events: pad hits, MIDI from the unit, transport, project/bank selection, pads and settings changed by hand on the unit (type changed), and actions taken through this server. " +
      "Pass the returned cursor as `since` to get only new events. waitMs returns at the next event; listenMs collects everything for that long.",
    inputSchema: z.object({
      since: z.number().int().min(0).optional().describe("Return events with seq greater than this (the cursor from the last call)"),
      waitMs: z.number().int().min(0).max(50000).optional().describe("Long-poll: wait up to this long for a new event (default 0)"),
      listenMs: z.number().int().min(1).max(50000).optional().describe("Or: collect all events for this long, e.g. while the person plays a take"),
      types: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types"),
      limit: z.number().int().min(1).max(2000).optional().describe("At most this many (the newest), default 200"),
    }),
    annotations: READS,
  }, function* ({ since, waitMs, listenMs, types, limit }, ctx) {
    // In the background: listening to what already happened needs no unit.
    yield* Effect.forkDetach(session.ensure(), { startImmediately: true });
    const t = types as LiveEventType[] | undefined;
    // No cursor: when waiting or listening, return what happens next; otherwise, the recent past.
    const base = since ?? (waitMs || listenMs ? session.events.cursor : Math.max(0, session.events.cursor - (limit ?? 200)));
    if (listenMs) yield* waitAWhile(listenMs, ctx);
    const got = waitMs && !listenMs ? yield* session.events.wait(base, waitMs, t) : session.events.since(base, { types: t });
    yield* session.view.checked();
    const list = got.slice(-(limit ?? 200));
    const cursor = list.length ? Math.max(session.events.cursor, list.at(-1)!.seq) : session.events.cursor;
    const lines = list.map((e) => JSON.stringify(e));
    return ok(`cursor: ${cursor}\nevents: ${list.length}${got.length > list.length ? ` (${got.length - list.length} older ones skipped)` : ""}\n${lines.join("\n")}`);
  });

  tool("analyze_playing", {
    title: "Measure recent playing",
    description:
      "Measure the last N seconds of pad hits: tempo, timing against a 16th grid, swing, per-pad timing (and the pad most off), velocities, repeated phrases, and a step-grid transcription.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window length, default 16"),
      bpm: z.number().min(30).max(300).optional().describe("Grid tempo if you know it (otherwise MIDI clock or an estimate)"),
      listenSeconds: Listen,
    }),
    annotations: READS,
  }, function* ({ seconds, bpm, listenSeconds }, ctx) {
    const window = yield* hear(session, listenSeconds, seconds, ctx);
    const names = yield* session.hitNames(window);
    const r = session.analyze(window, bpm, names);
    const { grid, ...rest } = r;
    return ok(rest, ...(grid ? [`Transcription (16th grid):\n${grid}`] : []));
  });

  tool("hear_unit", {
    title: "Listen to the unit's sound",
    description:
      "Record what the 404 plays, over USB, and measure it: how loud, when each sound starts, and its note. Give hits to play pads for it, or leave them out to hear what's playing. " +
      "Good for checking that a sound works, is in tune or isn't too loud. Saves a WAV on the computer.",
    inputSchema: z.object({
      seconds: z.number().min(0.5).max(40).optional().describe("Default 3, or as long as the hits take"),
      hits: Hits.optional(),
      name: z.string().max(64).optional().describe("Local file name (no extension)"),
    }),
    annotations: PLAYS,
  }, function* ({ seconds, hits, name }) {
    const pcm = yield* session.hear(seconds ?? Math.min(40, Math.max(3, ...(hits ?? []).map((h) => (h.atMs ?? 0) / 1000 + 2))), hits);
    const path = join(kit.computer.soundsDir(), `${safeName(name ?? `heard-${stamp()}`)}.wav`);
    yield* attempt(() => writeFileSync(path, encodeWav(pcm)));
    const report = heard(pcm);
    return ok({ ...report, ...(report.silent ? { note: "Nothing came through. Is the pad empty, or the USB output turned down on the unit?" } : {}), path });
  });

  tool("capture_playing", {
    title: "Capture recent playing as a pattern",
    description: "Turn the last N seconds of pad hits into a pattern. Saves it locally as .BIN and .mid and returns step notes you can edit, play or write to the unit.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional(),
      bars: z.number().int().min(1).max(16).optional().describe("Force a length (default: fit 1/2/4/8/16 bars)"),
      name: z.string().max(64).optional().describe("Local file name (no extension)"),
      listenSeconds: Listen,
    }),
    annotations: READS,
  }, function* ({ seconds, bpm, bars, name, listenSeconds }, ctx) {
    const c = yield* session.capture(yield* hear(session, listenSeconds, seconds, ctx), bpm, bars ?? 0, name);
    const d = yield* describePattern(session, c.pattern);
    return ok({ bpm: c.bpm, files: c.files, bars: d.bars, notes: d.notes }, d.grid);
  });

  tool("compare_playing", {
    title: "Compare playing with a pattern",
    description:
      "Practice drills: compare the last N seconds of pad hits with a target pattern (a grid, step notes, a slot or a .BIN file). Returns a score, hits, misses and extra notes per pad, timing, accents, the most-missed steps and a grid. " +
      "If the take was played along with play_pattern (best with a click), timing is against that: early or late, and offBySteps if they came in off the beat.",
    inputSchema: z.object({
      ...PatternSource,
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional().describe("Tempo the person played at (default: what play_pattern played, MIDI clock, then the tempo set on the unit)"),
      listenSeconds: Listen,
    }),
    annotations: READS,
  }, function* (a, ctx) {
    const { p } = yield* resolvePattern(kit, a);
    const { grid, ...report } = yield* session.compare(yield* hear(session, a.listenSeconds, a.seconds, ctx), p, a.bpm);
    return ok(report, grid);
  });
}
