/** See and measure: status, the live timeline, and what the person just played. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { heard } from "../../analysis/hearing";
import { encodeWav } from "../../audio/pcm";
import { attempt } from "../../errors";
import type { LiveEventType } from "../../live/events";
import { foldGrid } from "../../formats/grid";
import { info } from "../../formats/pattern";
import { stamp } from "../../live/session";
import { safeName } from "../audio";
import { briefChange, timeline } from "../brief";
import { DOOM_OS_GUIDE } from "../guide";
import { drawPattern, hear, listNotes, resolvePattern } from "../playing";
import { AsNotes, Hits, Listen, PatternSource, PLAYS, READS } from "../schemas";
import { ok, waitAWhile, type Kit } from "../tool";

const EVENT_TYPES = ["pad", "midi", "transport", "selection", "changed", "agent", "device-error", "connection"] as const;
/** What the agent did itself is no news to it, so it's only told if it asks. */
const NEWS = EVENT_TYPES.filter((t) => t !== "agent");
/** By default a long poll waits for a pause this long, so that a phrase is one answer and not one per note. */
const PAUSE_MS = 2000;
/** The transcription of a long take: its last bars. */
const BARS_SHOWN = 8;
const unnamed = <A extends { name: string }>(xs: A[]) => xs.map(({ name: _name, ...x }) => x);

export function listenTools(kit: Kit) {
  const { session, tool } = kit;

  tool("status", {
    title: "Unit status",
    description: "What's connected, firmware mode, current project/bank/pad, the tempo they hear (tempoNow), what was last changed by hand on the unit, undo/redo depth, what's playing, and the event cursor.",
    inputSchema: z.object({}),
    annotations: READS,
  }, function* () {
    const { changedByHand, history: { undoDepth, redoDepth, lastChange }, ...now } = yield* session.status();
    return ok({
      ...now,
      // Said where the agent finds out that it needs it.
      ...(now.firmware === "doomos" ? { doomOsGuide: DOOM_OS_GUIDE } : {}),
      changedByHand: changedByHand.slice(-3).flatMap((e) => (e.type === "changed" ? [{ secondsAgo: Math.round((Date.now() - e.t) / 1000), ...briefChange(e, { was: false }) }] : [])),
      history: { undoDepth, redoDepth, lastChange },
    });
  });

  tool("events", {
    title: "Live events",
    description:
      "Live events: pad hits, MIDI from the unit, transport, project/bank selection, pads and settings changed by hand on the unit (type changed). " +
      "Pass the returned cursor as `since` to get only new events. waitMs waits for the person to do something and returns once they pause, so one call gets a whole phrase; listenMs listens for a fixed time. Don't poll in short steps.",
    inputSchema: z.object({
      since: z.number().int().min(0).optional().describe("Return events with seq greater than this (the cursor from the last call)"),
      waitMs: z.number().int().min(0).max(50000).optional().describe("Wait up to this long for something to happen and then for a pause (pauseMs). Best long, e.g. 45000 (default 0)"),
      pauseMs: z.number().int().min(0).max(10000).optional().describe("With waitMs: how long nothing new has to happen before it returns, default 2000. More for sparse playing. 0 returns at the first event, to react at once"),
      listenMs: z.number().int().min(1).max(50000).optional().describe("Or: collect all events for this long, e.g. while the person plays a take"),
      types: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types (default: all but agent, which is what you did yourself)"),
      limit: z.number().int().min(1).max(1000).optional().describe("At most this many hits and other lines (the newest), default 200"),
    }),
    annotations: READS,
  }, function* ({ since, waitMs, pauseMs, listenMs, types, limit }, ctx) {
    // In the background: listening to what already happened needs no unit.
    yield* Effect.forkDetach(session.ensure(), { startImmediately: true });
    const t: LiveEventType[] = types?.length ? types : NEWS;
    // No cursor: when waiting or listening, return what happens next; otherwise, the recent past.
    // A cursor from before this server started is ahead of it, and nothing would ever come after it.
    const from = since !== undefined && since > session.events.cursor ? 0 : since;
    const base = from ?? (waitMs || listenMs ? session.events.cursor : Math.max(0, session.events.cursor - (limit ?? 200)));
    if (listenMs) yield* waitAWhile(listenMs, ctx);
    if (waitMs && !listenMs) yield* session.events.wait(base, waitMs, t, pauseMs ?? PAUSE_MS);
    // Together, so that nothing falls between them while the names are checked.
    const got = session.events.since(base, { types: t }), cursor = session.events.cursor;
    yield* session.view.checked();
    const { text, skipped } = timeline(got, limit ?? 200);
    return ok(`cursor: ${cursor}\nevents: ${got.length}${skipped ? ` (the first ${skipped} lines are left out)` : ""}\n${text}`);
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
    const { grid, timing, dynamics, ...rest } = r;
    // Pads are named in padsUsed.
    return ok({ ...rest, timing: timing && { ...timing, perPad: unnamed(timing.perPad) }, dynamics: dynamics && { ...dynamics, perPad: unnamed(dynamics.perPad) } },
      ...(grid ? [`Transcription (16th grid):\n${foldGrid(grid, BARS_SHOWN)}`] : []));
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
    description: "Turn the last N seconds of pad hits into a pattern. Saves it on the computer as .BIN and .mid and returns it as a step grid. write_pattern and play_pattern take the .BIN as file, which keeps it exact.",
    inputSchema: z.object({
      seconds: z.number().min(2).max(600).optional().describe("Window, default 16"),
      bpm: z.number().min(30).max(300).optional(),
      bars: z.number().int().min(1).max(16).optional().describe("Force a length (default: fit 1/2/4/8/16 bars)"),
      name: z.string().max(64).optional().describe("Local file name (no extension)"),
      listenSeconds: Listen,
      notes: AsNotes,
    }),
    annotations: READS,
  }, function* ({ seconds, bpm, bars, name, listenSeconds, notes }, ctx) {
    const c = yield* session.capture(yield* hear(session, listenSeconds, seconds, ctx), bpm, bars ?? 0, name);
    return ok({ bpm: c.bpm, files: c.files, bars: info(c.pattern).bars, ...(notes ? { notes: listNotes(c.pattern) } : {}) }, yield* drawPattern(session, c.pattern));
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
    // The grid has the pads' names.
    return ok({ ...report, perPad: unnamed(report.perPad) }, foldGrid(grid));
  });
}
