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

- Watch: events (long-poll with waitMs), analyze_playing, capture_playing, compare_playing (score playing against a pattern).
- Read: status, project, read_pad, read_pattern, analyze_sample, list_files, read_file, list_effects.
- Play: trigger_pads, play_pattern, stop_playback, preview_pad, send_midi, select_project.
- Sounds: make_sound, then load_sample (one pad) or load_kit (many pads, one undo). export_sample copies a pad to the computer.
- Change: set_pad, chop_pad, pad_action, move_pad, write_pattern, write_chain, set_project, set_effect (by name), write_file, and more.
- Undo: every change is saved first, so try things freely. undo, redo and changes work across restarts.

Firmware and bootloader files are refused. Pads and pattern slots are A1..J16. Steps are 16th notes. Read the sp404://guide resource for MIDI details and limits.`;

/** Added for agents that come in through a server (hosted or your own). */
export const REMOTE_INSTRUCTIONS = `${INSTRUCTIONS}

The 404 is plugged into the person's computer, which is linked to this server. File paths are on that computer. If a tool says no computer is linked or it's offline, tell the person what the tool says to run.`;

export const GUIDE = {
  uri: "sp404://guide",
  name: "guide",
  title: "SP-404MKII live connection guide",
  description: "Pads, events, MIDI mapping, how changes work, DOOM OS notes and limits.",
  mimeType: "text/markdown",
};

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
- Each target has its own effect list (list_effects). bus1/bus2 and bus3/bus4 differ, and input has vocal effects. On bus1/bus2, Direct FX1-5 are whatever is assigned to the five effect buttons.

## Samples
- analyze_sample finds transients and guesses a loop's tempo. chop_pad sets chop points at transients or in equal slices, between the pad's start and end.
- Chop points include the first slice's start, as on the unit.

## Practice
- compare_playing lines the target loop up with what the person played and scores it.
- A play-along take: play_pattern with clickPad (a short sound), countIn and muted: true, then compare_playing with the listenSeconds its reply gives. Timing is then against your click: early or late in ms, and offBySteps if they came in off the beat. Hits during the count-in or after the click are left out.
- Playing along with an unmuted demo works the same way, against the demo.
- A plain click to play over: play_pattern with notes [], bars, clickPad and click: true. analyze_playing then times the playing against it.
- To hear a take, pass listenSeconds to compare_playing, analyze_playing or capture_playing: it waits while the person plays, then measures. events with listenMs returns everything heard in that time.
- Hits are matched to the nearest 16th, so swing shows up as late off-beats.
- With no click, demo or MIDI clock to go by, timing is against the person's own average: it shows parts ahead of or behind each other, not a whole take that leans early or late.
- Timing against a click includes a few ms of USB latency.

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
- The unit can be unplugged or turned off at any time, and it reconnects on its own when it's back (connection events show both). A change cut short fails, but may be half done: undo takes it back.
`;
}
