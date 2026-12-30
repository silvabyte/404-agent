# DOOMOS/BINDINGS.DAT

Could 404-agent load DOOM OS instruments and kits by writing this file? **Very likely, but nobody has tried it on a unit, so it doesn't yet.** Kits are still loaded on the unit, and 404-agent notices when one is (the `changed` event).

This is for DOOM OS 0.7.4 (651C). It comes from studying the 0.7.4 image, its manual and changelog, and reading one user's unit. Nothing was written to a unit. It describes the format in our own words and has none of DOOM OS's code, presets or sounds.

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
- It skips records with an unknown type or a setting out of range.
- After that it works from memory. If the file's size has changed when it saves, it doesn't save.
- It plays the instrument live from the record. Roland's own screens play the pad's sample.
- Instruments and kits are built into the firmware. A loaded kit is just 13 to 16 instruments.

No MIDI, SysEx or serial message that loads one was found.

## How sure

- On the unit, the file was 1,440 bytes: a header and 17 records. The project had 17 instruments.
- Sample sizes worked out from the 0.7.4 image matched all 17 sample files on the unit.
- Records built from this layout were read correctly by DOOM OS's own reader in an emulator.
- **Not checked:** the file's bytes from a unit, and a write to a unit.

## How loading could work

1. Check for DOOM OS 0.7.4, version 1 and 84-byte records, with no `.TMP` or `.BAK`. Refuse anything else.
2. Put a sample on the pad: 48 kHz, 16-bit, mono.
3. Switch to another project, so DOOM OS lets go of the file.
4. Add the record and keep all the others.
5. Switch back. DOOM OS reads the file.

Every file is saved first, so a kit loaded this way could be undone. On the unit it can't be.

DOOM OS's own kit presets and sounds can't ship with 404-agent. Its [license](https://github.com/klangfeld-labs/doom-os/blob/main/LICENSE) restricts copying. A kit that the user already loaded could be copied between their own projects.

## Before building it

1. Read the bytes of a real file. `read_file` saves it on the computer the 404 is plugged into.
2. Try one instrument in an empty project, open its editor in DOOM OS, change a setting, and check that the record is still there.
3. Ask [DOOM OS](https://github.com/klangfeld-labs/doom-os)'s maker if the format is meant to stay. A supported way in, such as a MIDI message, would be better.
