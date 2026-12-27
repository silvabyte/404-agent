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

export const INSTRUCTIONS = `You're connected live to a Roland SP-404MKII over USB. The person is usually at the unit, playing it. Follow their lead.

- Watch: events (long-poll with waitMs), analyze_playing, capture_playing.
- Read: status, project, read_pad, read_pattern, list_files, read_file.
- Play: trigger_pads, play_pattern, stop_playback, preview_pad, send_midi, select_project.
- Sounds: make_sound, then load_sample to put it on a pad. export_sample copies a pad to the computer.
- Change: set_pad, pad_action, move_pad, write_pattern, write_chain, set_project, set_effect, write_file, and more.
- Undo: every change is saved first, so try things freely. undo, redo and changes work across restarts.

Firmware and bootloader files are refused. Pads and pattern slots are A1..J16. Steps are 16th notes. Read sp404://guide for MIDI details and limits.`;

export function guide(firmware: FirmwareMode): string {
  return `# SP-404MKII guide

## Pads and patterns
- 16 projects. Each has 10 banks (A-J) of 16 pads, labelled A1..J16. Pads 1-4 are the top row, 13-16 the bottom row.
- Pattern slots use the same labels. Tools use 16th-note steps (16 per 4/4 bar).
- Samples are 48 kHz, 16-bit. Start, end, loop and chop points are in frames (48000 per second).

## Events
- \`pad\`: a pad hit. Velocity and exact timing need PAD Note Out = ON on the unit. Without it, hits come from a serial poll: no velocity, ~100 ms resolution.
- \`midi\`: CC, program change and chromatic notes from the unit.
- \`transport\`: MIDI start/stop/continue, if the unit sends them. MIDI clock sets \`tempoFromClock\` in status.
- \`selection\`: the project or bank changed on the unit.
- \`agent\`: things done through this server, including notes you played (they aren't echoed as \`pad\`).
- Pass the last \`seq\` as \`since\` to get only new events.

## MIDI
- Mode A: banks A-J are channels 1-10. Each bank uses notes 36-51, from the bottom row up (pad 13 = 36, pad 1 = 48).
- To play a pad at different pitches, use channel 16, notes 36-60: it plays the selected pad chromatically. Other notes on bank channels don't change pitch.
- Effects: bus1-4 are channels 1-4, input is channel 5. CC 83 picks the effect, CC 19 turns it on/off, CC 16/17/18/80/81/82 are CTRL 1-6.

## Changes
- Each change is saved before and after. If the person changed something by hand, that's saved first, so undo never loses their work.
- Changing another project, or patterns and pad files in the current one, switches projects briefly. Playback stops for a moment.
- The unit can't report effect settings, so undo only restores effect values you set.
- These commands come from reverse engineering and have only run on a simulated unit. If the real unit errors or acts oddly, tell the person and undo.

## Firmware: ${firmware}
- DOOM OS is a community patch of stock 5.52. It uses the same USB links.
- DOOM OS keeps its own data for each project. Nobody has tested how it reacts to a pattern written from outside, so after writing one, ask the person to check, and undo if needed.
- If you mention DOOM OS shortcuts, use only these:
${DOOMOS_SHORTCUTS.map((s) => `  - ${s}`).join("\n")}

## Limits
- You see pad hits, not audio. Don't claim to have heard anything.
- If status shows no serial or no MIDI, tell the person: plug USB-C straight in (no hub), run \`404-agent doctor\`, turn on PAD Note Out.
`;
}
