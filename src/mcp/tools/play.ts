/** Play the unit. Nothing here changes what's saved on it. */
import { Effect } from "effect";
import { z } from "zod";
import { problem, type Problem } from "../../errors";
import { notes } from "../../formats/pattern";
import type { MidiOut } from "../../live/session";
import { hasPitches, resolvePattern } from "../playing";
import { Hits, padIndex, PadLabel, PatternSource, PLAYS } from "../schemas";
import { fail, ok, waitAWhile, type Kit } from "../tool";

// One flat object rather than a union: some model providers reject oneOf/const in tool schemas.
const MIDI_FIELDS = {
  note_on: ["channel", "note", "velocity"],
  note_off: ["channel", "note"],
  cc: ["channel", "controller", "value"],
  program_change: ["channel", "program"],
  start: [], stop: [], continue: [],
} as const;
const b7 = () => z.number().int().min(0).max(127).optional();
const MidiMessage = z.object({
  type: z.enum(Object.keys(MIDI_FIELDS) as [keyof typeof MIDI_FIELDS, ...Array<keyof typeof MIDI_FIELDS>]),
  channel: z.number().int().min(1).max(16).optional().describe("1-16 (all but start/stop/continue)"),
  note: b7().describe("note_on/note_off"),
  velocity: b7().describe("note_on"),
  controller: b7().describe("cc"),
  value: b7().describe("cc"),
  program: b7().describe("program_change"),
});
type MidiIn = z.infer<typeof MidiMessage>;

function toMidiOut(m: MidiIn): Effect.Effect<MidiOut, Problem> {
  const missing = MIDI_FIELDS[m.type].filter((f) => m[f] === undefined);
  return missing.length ? problem(`${m.type} needs ${missing.join(", ")}`) : Effect.succeed(m as MidiOut);
}

const VIA = "The unit rendered it with its pitches, and it plays through its USB input. If they hear nothing: UTILITY > SYSTEM > MIDI > MIDI EXT SRC has to be GATE or TOGGLE, and EXT SOURCE off before it plays";

export function playTools(kit: Kit) {
  const { session, tool } = kit;

  tool("trigger_pads", {
    title: "Play pads",
    description: "Hit pads on the unit, now or at offsets in ms.",
    inputSchema: z.object({
      hits: Hits,
    }),
    annotations: PLAYS,
  }, function* ({ hits }) { return ok({ played: yield* session.trigger(hits) }); });

  tool("play_pattern", {
    title: "Play a pattern",
    description:
      "Play a pattern on the unit in the background: a grid, step notes, a slot on the unit, or a local .BIN file. " +
      "For a drill, add a click (clickPad, countIn) and muted: true so the person plays along; compare_playing then times them against the click. Stop with stop_playback. Writes nothing. " +
      "Pitches play from a slot only. The unit renders those first, silently, for as long as the pattern lasts.",
    inputSchema: z.object({
      ...PatternSource,
      bpm: z.number().min(30).max(300).optional().describe("Default: the tempo set on the unit"),
      loops: z.number().int().min(1).max(64).optional().describe("Default 2"),
      clickPad: PadLabel.optional().describe("Pad to click with on each beat (a short sound: rim, hat, stick)"),
      countIn: z.number().int().min(0).max(4).optional().describe("Bars of click first, default 1 with clickPad"),
      click: z.boolean().optional().describe("Keep clicking while the pattern plays"),
      muted: z.boolean().optional().describe("Leave the pattern's notes out, so the person plays them"),
    }),
    annotations: PLAYS,
  }, function* (a, ctx) {
    if ((a.click || a.countIn) && !a.clickPad) return fail("click and countIn need clickPad");
    if (a.muted && (!a.clickPad || (a.countIn === 0 && !a.click))) return fail("muted needs a click to play along with: clickPad, and countIn or click");
    yield* session.ensure();
    const { p, what, dropped, project } = yield* resolvePattern(kit, a);
    const loops = a.loops ?? 2;
    const clickPad = a.clickPad === undefined ? undefined : yield* padIndex(a.clickPad);
    const countIn = clickPad === undefined ? 0 : (a.countIn ?? 1);
    const click = { clickPad, countIn, click: a.click, muted: a.muted }, pitched = hasPitches(p) && !a.muted;
    if (pitched && (a.slot === undefined || a.notes || a.grid !== undefined || project === undefined)) {
      return fail("This has pitches, and only the unit can play those, from a slot. write_pattern it to a free slot, then play_pattern with that slot. undo takes it off again");
    }
    const { bpm, ...len } = pitched
      ? yield* session.playSlot(p, { project1: project!, slot: yield* padIndex(a.slot!), bpm: a.bpm, loops, what, click, meanwhile: (ms) => waitAWhile(ms, ctx, "the unit is rendering it") })
      : yield* Effect.gen(function* () {
        const at = a.bpm ?? (yield* session.view.tempoNow(project))?.bpm ?? 90;
        return { ...(yield* session.play(p, at, loops, what, click)), bpm: at };
      });
    const s1 = (ms: number) => Math.round(ms / 100) / 10;
    const clickOnly = clickPad !== undefined && (a.muted || !notes(p).length);
    const listenFor = Math.min(50, Math.ceil(Math.round(len.totalMs) / 1000) + 1);
    return ok({
      playing: !clickOnly ? what : notes(p).length ? `click only (${what})` : "click",
      bpm,
      loops,
      seconds: s1(len.totalMs),
      ...(countIn ? { countInSeconds: s1(len.countInMs) } : {}),
      ...(dropped ? { droppedNotes: dropped } : {}),
      ...(pitched ? { pitches: VIA } : {}),
      ...(clickPad === undefined ? {} : notes(p).length
        ? { next: `To score the take: compare_playing with listenSeconds ${listenFor}` }
        : { next: `To time playing over it: analyze_playing with listenSeconds ${listenFor}` }),
    });
  });

  tool("stop_playback", {
    title: "Stop playback",
    description: "Stop play_pattern.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, function* () { return ok({ stopped: yield* session.stop() }); });

  tool("send_midi", {
    title: "Send MIDI",
    description: "Send MIDI to the unit: note on/off, CC, program change, start/stop/continue.",
    inputSchema: z.object({ messages: z.array(MidiMessage).min(1).max(256) }),
    annotations: PLAYS,
  }, function* ({ messages }) { return ok({ sent: yield* session.sendMidi(yield* Effect.forEach(messages, toMidiOut)) }); });

  tool("select_project", {
    title: "Switch project",
    description: "Switch the unit to project 1-16. Playback stops for a moment.",
    inputSchema: z.object({ project: z.number().int().min(1).max(16) }),
    annotations: PLAYS,
  }, function* ({ project }) {
    yield* session.selectProject(project);
    return ok({ selected: project });
  });
}
