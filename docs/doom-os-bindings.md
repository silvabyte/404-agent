# DOOMOS/BINDINGS.DAT

How 404-agent loads DOOM OS instruments from the computer: it writes this file. `load_instrument`, `set_instrument` and `load_kit` do it, and the simulated unit reads it the way DOOM OS does.

This is for DOOM OS 0.7.4 (651C). It comes from studying the 0.7.4 image, its manual and changelog, and testing on one unit. It describes the format in our own words and has none of DOOM OS's code, presets or sounds.

## Where it is

DOOM OS keeps its own data in `ROLAND/SP-404MKII/PROJECT_xx/DOOMOS/`, for each project: `DOOMEQ.EQ` and `BINDINGS.DAT`. The same names ending in `.TMP` and `.BAK` are used while saving. Snapshots include that folder.

## Layout

All numbers are little-endian. There is no checksum.

The header is 12 bytes: `DENG`, the version (1), and the record size (84). Records follow, 84 bytes each. An instrument's record:

| Offset | Size | Meaning |
|---|---|---|
| 0 | 1 | Pad, 0-159 (A1 = 0) |
| 1 | 1 | Number of settings used |
| 2 | 2 | Zero |
| 4 | 4 | Instrument type, in letters |
| 8 | 4 | Length of the pad's sample, in frames |
| 12 | 4 | Size of the pad's sample file: (frames + 256) x 2 |
| 16 | 24 | The pad's name, byte for byte as stored for the pad |
| 40 | 40 | Up to 10 settings, 4 bytes each. The last one used is always the level: 0-24 for -12 to +12 dB. What the others mean is in `src/doomos/instruments.ts` |
| 80 | 4 | ID, unique in the project |

Types: `KICK` `BASS` `HATS` `SNAR` `CLAP` `FMOP` `WAVE` `MALT` `PERC` `SYNT` `BD08` `BD09` `SD08` `SD09` `CP08` `TM08` `TM09` `RS08` `CB08` `MA08`.

Records with `STEP`, `LOCK` or `TRAK` in the type field hold parameter locks and track data. Their layout is different. Keep them as they are.

## What DOOM OS does with it

- It reads the file when a project loads, and links a record to its pad only if the sample size and the name both match. Other records stay unused.
- If a linked record's ID is 0, it gives it a new one and saves the file. So a written record that comes back with an ID was linked.
- It skips records with an unknown type or a setting out of range.
- After that it works from memory. If the file's size has changed when it saves, it doesn't save.
- It plays the instrument live from the record.
- Instruments and kits are built into the firmware. A loaded kit is just 13 to 16 instruments.

No MIDI, SysEx or serial message that loads one was found.

## What was tested

On a unit, with files written from the computer and a project switch, and nothing pressed on the unit:

- One instrument with our own settings: linked. Only the ID changed in the file.
- A record with the wrong pad name: not linked, as expected.
- A 16-pad kit of our own, using many types: all 16 linked.
- A kit the user had loaded in one project, copied to an empty one: all 17 instruments linked.

Later, by recording the unit over USB:

- The instruments sound themselves, not their stand-in samples: FM at 130.8 Hz on C3, Wave at 65.2 Hz on C2.
- A stand-in's length cuts its instrument off: with a 0.5 second sample, a long FM note stops at 0.5 seconds. So a stand-in has to last as long as the sound rings.
- Instruments ignore the pad's own pitch setting. Their pitch is one of their settings, and a note can carry its own.
- Notes 36-60 on MIDI channel 16 play exact pitches, with 48 as the instrument's own. The unit picks the pad: the one last used in its chromatic mode, which isn't always the selected one.
- The pad preview plays the pad that was selected before. So `preview_pad` selects its pad first.
- The unit only gives the settings of the project it's in. For others, 404-agent reads the saved `PADCONF.BIN`.

DOOM OS later added track records to the file and kept ours.

## How it's loaded

`src/doomos/unit.ts`:

1. Put a sample on the pad: a plain stand-in of our own (`stand-in.ts`), 48 kHz, 16-bit, mono. An instrument can't be on an empty pad.
2. Switch to another project, so that the unit saves the pads and DOOM OS lets go of the file.
3. Stop if there's a `.TMP` or `.BAK`, another version or another record size.
4. Add the record with ID 0, and keep all the others. The pad's name and the sample's size are copied from the pad settings the unit saved: 404-agent fills names out with spaces, DOOM OS with zeros.
5. Switch back, and wait until the unit says the project is loaded.
6. Read the file again. An ID that's still 0 means that instrument didn't link. The answer says so.

The unit answers a project switch at once, and shows the new project about a second before its pads are there. A sample loaded in that second is lost. A second, longer `1A` message comes when it's done, and the client waits for that.

Renaming, moving or trimming a pad changes what the record has to match, so it's written again after those. Undo puts records back like everything else.

## Sounds and kits

DOOM OS's own presets, kits and sounds aren't in 404-agent. Its [license](https://github.com/klangfeld-labs/doom-os/blob/main/LICENSE) restricts copying. The named sounds and kits in `src/doomos/sounds.ts` are 404-agent's own settings. A kit the person loaded on the unit can be copied between their own projects (`load_kit` with `copyFrom`).

## Open

[DOOM OS](https://github.com/klangfeld-labs/doom-os)'s maker hasn't said if the format is meant to stay. A newer version of the file is left alone. A supported way in, such as a MIDI message, would be better.
