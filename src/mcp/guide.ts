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

You have full control of what's on the unit:
- See and measure: events (long-poll with waitMs), analyze_playing, capture_playing, status, project, read_pad, read_pattern, list_files, read_file.
- Play: trigger_pads, play_pattern, stop_playback, preview_pad, send_midi, select_project.
- Sounds: make_sound (synthesise, or process a local file with ffmpeg filters), load_sample (file or synth straight onto a pad), export_sample (pad -> local WAV).
- Change: set_pad (every pad setting), pad_action (truncate/normalize/emphasis/delete), move_pad, write_pattern, delete_pattern, write_chain, set_project (tempo, bank tempo/volume/protect, name), set_effect (bus/input effects over MIDI), write_file/delete_file (anything else), import_audio.
- Version control: every change above is committed to a git history before and after; undo, redo and changes work across restarts. So experiment freely and undo what doesn't work.
The only thing refused is firmware/bootloader files (brick risk).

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

## Changing the unit (versioned)
- Every change goes through the history: the affected state (files, pad settings, project settings, effect values you set) is read from the unit, committed, changed, read back and committed again. undo/redo replay those commits onto the unit; changes lists them, changes {id} shows a diff.
- If the human changed something on the unit by hand, it's committed as a "sync" before your change, so undo never loses their work.
- Pad and project-settings commands act on the current project: for another project the server switches to it and back (playback stops briefly).
- Writing patterns, chains, PADCONF.BIN or pictures into the current project switches away and back so the unit reloads them.
- Samples are 48 kHz 16-bit mono/stereo. Start/end/loop/chop points are in frames (48000 per second).
- Effects are set over MIDI CC (bus1-4 = channels 1-4, input = 5; CC 83 effect number, CC 19 on/off, CC 16/17/18/80/81/82 = CTRL 1-6). The unit can't report effect state, so undo only restores values you set.
- Never: firmware and bootloader files (SP404MKII_APP*, QSPI, factory images), the only hard block.
- These protocol details come from community reverse engineering of firmware 5.52 and were tested on a simulated unit. If the real unit reports an error or behaves differently, say so and undo.

## Firmware: ${firmware}
- Stock 5.52 and DOOM OS (a community patch of 5.52 by Klangfeld Labs that adds a sequencer, mixer and synth engines as a "shadow OS") use the same USB serial and MIDI links as far as anyone knows.
- DOOM OS keeps extra per-project data; snapshots keep it byte for byte. How DOOM OS reacts to stock pattern files changed behind it is untested: write, check with the human, undo if it misbehaves.
- If you mention DOOM OS button shortcuts, only use these (from its manual):
${DOOMOS_SHORTCUTS.map((s) => `  - ${s}`).join("\n")}

## Limits worth knowing
- You see pad hits, not audio. Don't claim to have heard anything.
- Timing data from MIDI is accurate to a few ms; from serial it is coarse.
- If status shows no serial or no MIDI, tell the human what to check (USB-C straight in with no hub; \`404-agent doctor\`; PAD Note Out).
`;
}
