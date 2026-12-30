/** Inputs that several tools share. What's written here is what agents see. */
import { z } from "zod";
import { attempt } from "../errors";
import { BUS_FX, CHROMATIC, GROOVES, HUMANIZE, PLAY_MODES } from "../formats/padblock";
import { GRID_KEY } from "../formats/compose";
import { BANKS, parsePadLabel } from "../formats/pads";

export const PadLabel = z.string().describe("A1..J16");
export const StepNote = z.object({
  step: z.number().int().min(0).describe("16th note, from 0"),
  pad: PadLabel,
  velocity: z.number().int().min(1).max(127).optional().describe("Default 110"),
  lengthSteps: z.number().int().min(1).optional().describe("Default 1"),
});
export const Bank = z.enum(BANKS.split("") as [string, ...string[]]);
export const Bars = z.number().int().min(1).max(64).describe("Pattern length in bars (4/4)");
export const Project = z.number().int().min(1).max(16).optional().describe("Project 1-16 (default: the unit's current project)");
// Waits stay under 50 s: MCP SDK clients time requests out at 60 s by default.
export const Listen = z.number().min(1).max(50).optional().describe("Wait this long first, while the person plays; the window defaults to this");

export const Grid = z.string().max(20000).optional().describe(`One row per pad, 16 steps per bar, as read_pattern draws them: "A1 |x... X... x..5 x---| x4". ${GRID_KEY}. x4 repeats a row; shorter rows loop`);

/** Off by default: a grid says nearly the same in a tenth of the size. */
export const AsNotes = z.boolean().optional().describe("Also list every note, for exact velocities and lengths. Long: the grid has velocities to within 7");

export const PatternSource = {
  grid: Grid,
  notes: z.array(StepNote).optional().describe("Or: a list of notes"),
  bars: Bars.optional().describe("Required with notes"),
  slot: PadLabel.optional().describe("Or: a pattern slot on the unit"),
  project: Project,
  file: z.string().optional().describe("Or: a local .BIN pattern file"),
};

export const Synth = z.object({
  seconds: z.number().min(0.01).max(60),
  layers: z.array(z.object({
    wave: z.enum(["sine", "triangle", "square", "saw", "noise"]),
    freq: z.number().min(1).max(20000).optional().describe("Start frequency Hz (default 220)"),
    freqEnd: z.number().min(1).max(20000).optional().describe("End frequency Hz (exponential sweep)"),
    sweepMs: z.number().min(1).max(60000).optional().describe("Sweep time (default the whole sound)"),
    gain: z.number().min(0).max(4).optional(),
    attackMs: z.number().min(0).max(10000).optional(),
    decayMs: z.number().min(1).max(60000).optional().describe("Exponential decay time constant; omit to sustain"),
    delayMs: z.number().min(0).max(60000).optional(),
    lowpassHz: z.number().min(10).max(24000).optional(),
    highpassHz: z.number().min(10).max(24000).optional(),
  })).min(1).max(16),
  drive: z.number().min(0.1).max(20).optional().describe("Soft-clip drive, default 1"),
  peakDb: z.number().min(-40).max(0).optional().describe("Normalise to this peak, default -1 dBFS"),
  stereo: z.boolean().optional(),
}).describe("Built-in synth: layers of oscillators/noise with pitch sweeps, envelopes and filters (e.g. a kick = sine 160->45 Hz sweep 80 ms, decay 250 ms)");

export const PadSettings = z.object({
  name: z.string().max(23).optional(),
  level: z.number().int().min(0).max(127).optional(),
  gate: z.boolean().optional(),
  loop: z.boolean().optional(),
  oneShot: z.boolean().optional().describe("Turning it on also turns gate and loop off, as the unit does"),
  fixedVelocity: z.boolean().optional(),
  chromatic: z.enum(CHROMATIC).optional(),
  playMode: z.enum(PLAY_MODES).optional(),
  pitchCoarse: z.number().int().min(-12).max(12).optional().describe("Semitones (vinyl off)"),
  pitchFine: z.number().int().min(-100).max(100).optional().describe("Cents (vinyl off)"),
  vinyl: z.boolean().optional(),
  bpmSync: z.boolean().optional(),
  bpm: z.number().min(40).max(200).optional().describe("The sample's own tempo"),
  timeStretch: z.number().min(50).max(150).optional().describe("Percent"),
  balance: z.number().int().min(13).max(115).optional().describe("Pan: 13 left, 64 centre, 115 right"),
  muteGroup: z.number().int().min(0).max(10).optional().describe("0 off"),
  padLink: z.number().int().min(0).max(10).optional().describe("0 off"),
  busFx: z.enum(BUS_FX).optional().describe("Which bus effect the pad goes through"),
  roll: z.number().int().min(0).max(10).optional().describe("Roll rate index, 0 off (2 = 1/4)"),
  attack: z.number().int().min(0).max(127).optional(),
  hold: z.number().int().min(1).max(100).optional(),
  release: z.number().int().min(0).max(127).optional(),
  groove: z.enum(GROOVES).optional(),
  rate: z.number().int().min(-7).max(7).optional(),
  humanize: z.enum(HUMANIZE).optional(),
  start: z.number().int().min(0).optional().describe("Start point, in sample frames (48 kHz)"),
  end: z.number().int().min(0).optional().describe("End point, in frames"),
  loopTop: z.number().int().min(0).optional().describe("Loop start, in frames"),
  chops: z.array(z.number().int().min(0)).max(16).optional().describe("Chop points in frames (replaces all 16)"),
});

/** The fields of an object, as text. For tools that take what another tool describes in full. */
const fields = (o: z.ZodObject) => Object.keys(o.shape).join(", ");
/**
 * The same input checked in full, but told to agents in one line: they get every tool's schema, so saying what each of 30
 * pad settings is in three tools costs more than all the other tools together.
 */
export const pointTo = <S extends z.ZodObject>(full: S, description: string) => z.looseObject({}).describe(description).pipe(full);
export const PadSettingsShort = pointTo(PadSettings, `As in set_pad: ${fields(PadSettings)}`);
export const SynthShort = pointTo(Synth, `As in make_sound: ${fields(Synth)}. A layer: ${fields(Synth.shape.layers.element)}; wave is ${Synth.shape.layers.element.shape.wave.options.join(", ")}`);

/** Hints for tools that only look, that act on the unit but leave nothing behind, and that change it (all versioned: undo/redo). */
export const READS = { readOnlyHint: true, openWorldHint: false } as const;
export const PLAYS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
export const CHANGES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

/** "A1".."J16" as a pad number, or an error the agent can read. */
export const padIndex = (label: string) => attempt(() => parsePadLabel(label));
