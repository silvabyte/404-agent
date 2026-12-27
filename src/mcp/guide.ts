/** What a connected agent should know about the unit and this bridge. Facts, not a persona. */
import type { FirmwareMode } from "../device/safety";

/** DOOM OS shortcuts from its README/manual (klangfeld-labs/doom-os). Only cite these. */
export const DOOMOS_SHORTCUTS = [
  "REMAIN + SUB PAD enters DOOM OS, EXIT leaves it",
  "PATTERN SELECT starts/stops; SHIFT + PATTERN SELECT undo; REMAIN + PATTERN SELECT redo",
  "SHIFT + pad 1 toggles FIXED VELOCITY; SHIFT + pad 9 cycles the metronome (ON, RECPLAY, OFF)",
  "PATTERN EDIT opens the pattern tools: quantize, swing, shift, double, halve, reverse, humanise, transpose",
  "RESAMPLE bounces the selected track in place",
];

export const INSTRUCTIONS = `This server is a live connection to a Roland SP-404MKII sampler over USB (serial file/status link + class-compliant USB MIDI). The person you're working with is usually at the unit, playing it.

You can: watch what they play in real time (events tool; long-poll with waitMs), measure it (analyze_playing), capture it as a pattern (capture_playing), play pads and patterns on the unit (trigger_pads, play_pattern, stop_playback), send MIDI (send_midi), read projects/patterns/files (status, project, read_pattern, list_files), back projects up to a local git store (snapshot, history), and save patterns locally (save_pattern). write_pattern and import_audio change files on the unit and only work if the human started the server with --allow-writes; you cannot turn that on. Firmware is never written.

There is no built-in "mode": coaching, jamming, teaching, producing and automating are all just ways of using these tools. Follow the human's lead.

Patterns use 16th-note steps and pad labels A1..J16 (banks A-J, pads 1-16; pad 1 is top-left, 13 is bottom-left). Read sp404://guide for MIDI mapping, firmware notes and limits.`;

export function guide(firmware: FirmwareMode): string {
  return `# SP-404MKII live connection: guide

## The unit
- 10 banks (A-J) x 16 pads = 160 pads per project, 16 projects. Pads are labelled A1..J16. On the grid, pads 1-4 are the top row and 13-16 the bottom row.
- Each project has a tempo, pad names (sample names, often empty), and up to 160 patterns (pattern slots use the same A1..J16 labels).
- Patterns are 480 PPQ internally; tools here use 16th-note steps (4 per beat, 16 per 4/4 bar).

## What you can see live (events tool)
- \`pad\`: a pad hit, with velocity when it came over MIDI. Needs the unit's UTILITY > SYSTEM > MIDI > PAD Note Out = ON. Without it, hits come from the serial status poll: no velocity, ~100 ms resolution, fast repeats merge.
- \`midi\`: CC / program change / chromatic notes the unit sends.
- \`transport\`: MIDI start/stop/continue, if the unit sends them (MIDI Sync Out; unconfirmed over USB). MIDI clock sets \`tempoFromClock\` in status.
- \`selection\`: project or bank changed on the unit.
- \`agent\`: things you (or another client) did through this server, so the timeline is complete.
- Every event has \`seq\` (pass the last one as \`since\`) and \`t\` (ms epoch).

## What you can do on the unit
- Play pads over USB MIDI (mode A: bank A-J = channel 1-10, notes 36-51; pad 13 = 36, pad 1 = 48; channel 16 notes 36-60 play the selected pad chromatically). Pitched notes sent to pad channels are not played chromatically.
- Send CC / program change / start/stop: what they do depends on the unit's MIDI settings and firmware.
- Notes you play are *not* echoed back as \`pad\` events (they appear as \`agent\` events instead).
- Switch projects (playback stops for a moment).

## Writes (opt-in by the human)
- Firmware and firmware-named files: never, under any flags.
- With --allow-writes only: pattern files (PTN*.BIN), pattern chains, and audio into SD:IMPORT/.
- Writing a pattern into the current project switches away and back so the unit reloads it; playback stops briefly. Suggest a snapshot first.
- PADCONF.BIN and .SMP samples are never written.

## Firmware: ${firmware}
- Stock 5.52 and DOOM OS (a community patch of 5.52 by Klangfeld Labs that adds a sequencer, mixer and synth engines as a "shadow OS") use the same USB serial and MIDI links as far as anyone knows.
- DOOM OS keeps extra per-project data; snapshots keep it byte for byte. Pattern writes are refused under DOOM OS unless the server was started with --doomos-pattern-writes.
- If you mention DOOM OS button shortcuts, only use these (from its manual):
${DOOMOS_SHORTCUTS.map((s) => `  - ${s}`).join("\n")}

## Limits worth knowing
- You see pad hits, not audio. Don't claim to have heard anything.
- Timing data from MIDI is accurate to a few ms; from serial it is coarse.
- If status shows no serial or no MIDI, tell the human what to check (USB-C straight in with no hub; \`404-agent doctor\`; PAD Note Out).
`;
}
