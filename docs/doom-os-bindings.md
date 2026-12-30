# DOOMOS/BINDINGS.DAT

Can 404-agent load DOOM OS instruments and kits by writing this file? **Yes. It worked on a real unit, but it isn't built in yet.** For now kits are loaded on the unit, and 404-agent notices when one is (the `changed` event).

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
| 40 | 40 | Up to 10 settings, 4 bytes each. The last one used is pitch in semitones, 0-24, with 12 as normal |
| 80 | 4 | ID, unique in the project |

Types: `KICK` `BASS` `HATS` `SNAR` `CLAP` `FMOP` `WAVE` `MALT` `PERC` `SYNT` `BD08` `BD09` `SD08` `SD09` `CP08` `TM08` `TM09` `RS08` `CB08` `MA08`.

Records with `STEP`, `LOCK` or `TRAK` in the type field hold parameter locks and track data. Their layout is different. Keep them as they are.

## What DOOM OS does with it

- It reads the file when a project loads, and links a record to its pad only if the sample size and the name both match. Other records stay unused.
- If a linked record's ID is 0, it gives it a new one and saves the file. So a written record that comes back with an ID was linked.
- It skips records with an unknown type or a setting out of range.
- After that it works from memory. If the file's size has changed when it saves, it doesn't save.
- It plays the instrument live from the record. Roland's own screens play the pad's sample.
- Instruments and kits are built into the firmware. A loaded kit is just 13 to 16 instruments.

No MIDI, SysEx or serial message that loads one was found.

## What was tested

On a unit, with files written from the computer and a project switch, and nothing pressed on the unit:

- One instrument with our own settings: linked. Only the ID changed in the file.
- A record with the wrong pad name: not linked, as expected.
- A 16-pad kit of our own, using many types: all 16 linked.
- A kit the user had loaded in one project, copied to an empty one: all 17 instruments linked.

DOOM OS later added track records to the file and kept ours.

**Not tested:** how it sounds, the instrument editor on a written record, and note pitches in patterns.

## How loading could work

1. Check for DOOM OS 0.7.4, version 1 and 84-byte records, with no `.TMP` or `.BAK`. Refuse anything else.
2. Put a sample on the pad: 48 kHz, 16-bit, mono.
3. Switch to another project, so DOOM OS lets go of the file.
4. Add the record, with ID 0, and keep all the others. Copy the pad's name exactly: 404-agent fills it out with spaces, DOOM OS with zeros.
5. Switch back. DOOM OS reads the file.
6. Read the file again. An ID that is still 0 means that instrument didn't link.

Every file is saved first, so a kit loaded this way could be undone. On the unit it can't be.

DOOM OS's own kit presets and sounds can't ship with 404-agent. Its [license](https://github.com/klangfeld-labs/doom-os/blob/main/LICENSE) restricts copying. A kit that the user already loaded could be copied between their own projects.

## Before building it

1. Have someone play a written instrument in DOOM OS, open its editor, change a setting, and check that the change was saved.
2. After a project switch, wait for the project to finish loading. A `load_sample` sent too soon was lost once, with no error.
3. Ask [DOOM OS](https://github.com/klangfeld-labs/doom-os)'s maker if the format is meant to stay. A supported way in, such as a MIDI message, would be better.
