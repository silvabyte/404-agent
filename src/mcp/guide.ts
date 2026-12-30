/** What a connected agent should know about the unit and this bridge. Facts, not a persona. */
import type { FirmwareMode } from "../device/safety";
import { GRID_LETTERS, GRID_PITCHES } from "../formats/compose";

/** DOOM OS shortcuts from its README/manual (klangfeld-labs/doom-os). Only cite these. */
export const DOOMOS_SHORTCUTS = [
  "REMAIN + SUB PAD enters DOOM OS, EXIT leaves it",
  "PATTERN SELECT starts/stops; SHIFT + PATTERN SELECT undo; REMAIN + PATTERN SELECT redo",
  "SHIFT + pad 1 toggles FIXED VELOCITY; SHIFT + pad 9 cycles the metronome (ON, RECPLAY, OFF)",
  "PATTERN EDIT opens the pattern tools: quantize, swing, shift, double, halve, reverse, humanise, transpose",
  "RESAMPLE bounces the selected track in place",
];

/** Loading them from here, and by hand from the DOOM OS 0.7.4 manual. */
const DOOMOS_INSTRUMENTS = `
### DOOM OS instruments
DOOM OS has 20 instruments: FM, Wave (phase distortion), Poly, Bass, Mallet, Kick, Snare, Hats, Clap, Perc, and 808 and 909 drums. They're played live on a pad, not sampled, and you can load and change them from here.
- load_instrument puts one on a pad by name ("fm", "wave synth", "808 kick", or a sound like "acid bass"), with any settings changed. set_instrument changes settings later. list_instruments explains each setting.
- load_kit loads whole kits of them (808, 909, new wave, boom bap, house, techno, trap, lo-fi) or mixes them with samples in one go.
- Their pads play, sequence and take pad settings and effects like any other. The person can edit them in DOOM OS.
- Loading switches projects for a second or two, so what's playing stops.
- The sounds and kits you load by name are 404-agent's own, not DOOM OS's presets. For the exact kits and presets that come with DOOM OS, the person loads one once, in any project, and load_kit with copyFrom copies that bank wherever it's wanted. By hand: hold REMAIN and press SUB PAD, hold SUB PAD and tap an empty pad, then SHIFT + VALUE to get to KITS and VALUE to choose, VALUE, a BANK button, VALUE. That replaces the whole bank, so pick an empty one: undo here can't bring back what it deletes. A \`changed\` event names the pads when it's done.
`;

export const INSTRUCTIONS = `You're connected live to a Roland SP-404MKII over USB. The person is usually at the unit, playing it. Follow their lead.

- Watch: events (long-poll with waitMs; type changed is something they changed by hand, like a new kit), analyze_playing, capture_playing, compare_playing (score playing against a pattern).
- Read: status, project, read_pad, read_pattern, analyze_sample, list_files, find_files (search the SD card), read_file, list_effects.
- Hear: hear_unit records the 404's sound and measures level and notes. Check new sounds with it.
- Play: trigger_pads, play_pattern, stop_playback, preview_pad, send_midi, select_project.
- Sounds: start with find_sounds. It takes an idea ("80s new wave", "warm bass", "909 kick") and finds DOOM OS instruments, SD card samples and loaded pads, with the style's tempo and feel. Load your picks with load_kit (many pads, one undo) or load_sample. make_sound synthesises new ones.
- DOOM OS instruments (FM, wave, poly, bass, 808, 909 and more): load_instrument and set_instrument. You can load them yourself. Don't send the person to the unit's menus for it.
- Change: set_pad, chop_pad, pad_action, move_pad, write_pattern, write_chain, set_project, set_effect (by name), write_file, and more.
- Beats: write patterns as grids, like A1 |x... x... x... x...| x4, and basslines and chords with a row per pitch, like B1 @Eb2 |x--. ....|. After writing one, offer to play it with play_pattern, and play it if they say yes. Don't send them to the unit's buttons for that.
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

## Writing beats
- write_pattern, play_pattern and compare_playing take a grid: one row per pad, 16 steps per bar.

      A1 |x... x... x... x...| x4
      A2 |.... X... .... X...| x4
      A3 |x.o. x.o. x.o. x.o.|

- ${GRID_LETTERS}.
- x4 at the end repeats a row. A shorter row loops to fill the pattern. More bars: |x... x... x... x... | x... x... x... x.x.|
- ${GRID_PITCHES}. Notes that overlap ring together as a chord. Otherwise each cuts off the last.

      B1 @C2  |x-x- .... ..x- ....|
      B1 @Eb2 |.... x-.. .... x---|

- Making a beat in a style: find_sounds for it, load_kit with a mix of what it finds (drums from the card or DOOM OS, a bass, a chord or lead sound) onto one empty bank, set_project with tempoHeard, then write_pattern in the style's feel, and offer to play it.
- A small change: write_pattern with startFrom (usually the same slot) and only the rows that change. The other pads keep their exact timing and velocity.
- A fill: startFrom with atBar, e.g. 4 for the last of four bars.
- play_pattern plays a grid without writing it, so you can try an idea first.

## What's on the unit now
- status, project, read_pad and grids are read from the unit when you ask, so they show changes made by hand.
- status shows the latest such changes in changedByHand, and events lists them as \`changed\`. A kit loaded on the unit shows up there a few seconds after it's done, so look before you ask what they loaded.
- tempoNow is the tempo they hear: the project's, or the selected bank's if tempoSelect is bank. set_project with tempoHeard sets it.

## Events
- \`pad\`: a pad hit. Velocity and exact timing need PAD Note Out = ON on the unit. Without it, hits come from a serial poll: no velocity, ~100 ms resolution.
- \`midi\`: CC, program change and chromatic notes from the unit.
- \`transport\`: MIDI start/stop/continue, if the unit sends them. MIDI clock sets \`tempoFromClock\` in status.
- \`selection\`: another project or bank was selected on the unit.
- \`changed\`: pads or settings were changed by hand on the unit, with the pads' new names. Changes in the selected bank show up within seconds, in other banks within a minute or when a pad is hit.
- \`agent\`: things done through this server, including notes you played (they aren't echoed as \`pad\`).
- Pass the last \`seq\` as \`since\` to get only new events.

## MIDI
- Mode A: banks A-J are channels 1-10. Each bank uses notes 36-51, from the bottom row up (pad 13 = 36, pad 1 = 48).
- Notes on bank channels always play a pad at its own pitch. So do trigger_pads and play_pattern. For a melody, write a pattern with pitches.
- Effects: bus1-4 are channels 1-4, input is channel 5. CC 83 picks the effect, CC 19 turns it on/off, CC 16/17/18/80/81/82 are CTRL 1-6.
- Each target has its own effect list (list_effects). bus1/bus2 and bus3/bus4 differ, and input has vocal effects. On bus1/bus2, Direct FX1-5 are whatever is assigned to the five effect buttons.

## Samples
- load_sample and load_kit also take sounds from the unit's SD card (SD:IMPORT/...). find_files finds them by words in the path, like "909 kick". The link is slow (about 90 KB/s), so big files take a while.
- find_sounds picks by style instead: era, genre, machine, character or kind of sound. Tags come from names and from what's known about the machines, so check with hear_unit before you promise anything. It shows one folder per machine. Name the machine to see all of them.
- For a beat in a style, mix sources: drums from a card folder or DOOM OS, bass and synths from DOOM OS instruments, and pads that are already loaded.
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
- These commands come from reverse engineering. If the unit errors or acts oddly, tell the person and undo.

## Firmware: ${firmware}
- DOOM OS is a community patch of stock 5.52. It uses the same USB links.
- DOOM OS keeps its own data for each project. If nobody has confirmed yet that it takes patterns written from outside, write_pattern's answer says so, once. Ask the person then, and record the answer with confirm_doom_os.
${DOOMOS_INSTRUMENTS}- If you mention DOOM OS shortcuts, use only these:
${DOOMOS_SHORTCUTS.map((s) => `  - ${s}`).join("\n")}

## Limits
- You only hear the unit through hear_unit, and it gives you measurements. Don't claim to have heard anything else.
- If status shows no serial or no MIDI, tell the person: plug USB-C straight in (no hub), run \`404-agent doctor\`, turn on PAD Note Out.
- The unit can be unplugged or turned off at any time, and it reconnects on its own when it's back (connection events show both). A change cut short fails, but may be half done: undo takes it back.
`;
}
