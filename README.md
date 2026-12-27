# 404-agent

A live connection between a **Roland SP-404MKII** and the AI agent you already use, such as **Claude Code**, over the [Model Context Protocol](https://modelcontextprotocol.io) (MCP).

404-agent has no agent of its own. It gives your agent eyes, ears and **full control** of the unit over its USB-C cable:

- **See** what you play as it happens: pad hits with velocity, knobs/CC, transport, project and bank changes.
- **Measure** it: tempo, timing against the grid, swing, per-pad flams, dynamics, repeated phrases, plus a step-grid transcription.
- **Play** the unit: hit pads, play patterns, preview pads, send MIDI.
- **Make sounds** on the computer (a built-in synth, or any local file run through ffmpeg filters) and **put them on pads**.
- **Change everything:** every pad setting (level, pitch, envelope, loop/gate/one-shot, start/end/chops, BPM sync, bus FX…), truncate/normalize/move/clear pads, patterns and chains, project tempo/bank settings/name, effects, and any other file on the unit.
- **Version control instead of permission switches:** every change is committed to a local git history before and after, and the agent (or you) can **undo** and **redo** it, across restarts.

Coaching, jamming, teaching, producing and automating aren't modes. They're things you ask your agent to do with those tools: "watch me play and tell me if I'm rushing", "make me a dusty 808 kick on A5 and tune it down two semitones", "chop the loop on B1 into 8 and put bus 1 on it", "write a half-time variation of A1 and play it", "that was worse, undo it".

It works with **stock firmware 5.52** and with **DOOM OS** (see [DOOM OS](#doom-os)). The one thing it will **never** do is write firmware or bootloader files (see [Safety](#safety)).

**Platform: Linux, Arch first.** No native dependencies: the serial port goes through `stty` and `/dev/ttyACM*`, MIDI through ALSA rawmidi devices. macOS and Windows aren't supported for real hardware, but the simulated unit (`--fake`) runs anywhere Bun does.

---

## Connect Claude Code

1. **Install** (needs [Bun](https://bun.sh) ≥ 1.3; on Arch: `sudo pacman -S --needed bun git`):
   ```sh
   git clone https://github.com/silvabyte/404-agent.git
   cd 404-agent
   bun install
   ```

2. **Try it on the simulated unit first** (no hardware; a simulated player loops a beat with rushed hi-hats). From the repo folder:
   ```sh
   claude mcp add -s user sp404-sim -- bun "$PWD/src/cli.ts" mcp --fake --fake-play --firmware doomos
   ```
   Start `claude` anywhere and ask: *"Use sp404-sim: what am I playing, and is anything off?"*

3. **Your real 404** (after the [Arch Linux setup](#arch-linux-setup) and [plugging it in](#plug-in-your-404)):
   ```sh
   claude mcp add -s user sp404 -- bun "$PWD/src/cli.ts" mcp --firmware doomos     # or --firmware stock
   ```
   There's no write switch: the agent can change anything on the unit except firmware, and every change can be undone (see [Version control](#version-control-undo-and-redo)). If you added the server with `--allow-writes` before, re-add it without (`claude mcp remove sp404 -s user` first): the flag no longer exists.

Check with `claude mcp list`, or `/mcp` inside Claude Code. The server starts even if the unit is off or unplugged, and it connects when the unit appears.

**Starter prompts.** The server ships four starter prompts. In Claude Code they show up as slash commands: `/mcp__sp404__jam`, `/mcp__sp404__coach`, `/mcp__sp404__teach` and `/mcp__sp404__produce`, each with an optional focus. They're just a first message; say whatever you like instead.

**Other MCP clients.** Any client that runs stdio servers works. The config is:
```json
{ "mcpServers": { "sp404": { "command": "bun", "args": ["/path/to/404-agent/src/cli.ts", "mcp", "--firmware", "stock"] } } }
```

### What the agent gets

| Tool | What it does |
|---|---|
| `status` | What's connected (serial, MIDI, simulated?), firmware mode, current project/bank/pad, project tempo, undo/redo depth, what's playing, the event cursor |
| `events` | The live timeline. Pass `since` (the last cursor) to get only new events. Set `waitMs` to long-poll, so the call returns as soon as you hit something |
| `analyze_playing` | Measurements over the last N seconds: tempo (MIDI clock, given, or estimated), offset and spread against a swing-aware 16th grid, swing %, per-pad timing and the pad furthest off the rest, velocities, repeated phrases, a quantised transcription. Numbers only |
| `capture_playing` | Turn the last N seconds into a pattern: saved locally as `.BIN` + `.mid`, returned as editable step notes |
| `trigger_pads` | Hit pads on the unit now, or at offsets in ms |
| `play_pattern` / `stop_playback` | Play step notes, a slot from the unit, or a local `.BIN` over MIDI, in the background |
| `send_midi` | Note on/off, CC, program change, start/stop/continue |
| `project`, `read_pad`, `read_pattern`, `list_files`, `read_file` | Read project settings, pads (every setting), patterns (as step notes + grid) and files |
| `select_project`, `preview_pad` | Switch the unit's project; preview a pad over serial |
| `make_sound` | Synthesise a sound or process a local file with an ffmpeg filter chain, into a local WAV |
| `load_sample` | Put a file or a synth spec straight onto a pad (converted to 48 kHz/16-bit), with a name and pad settings |
| `export_sample` | Copy a pad's sound to the computer as a WAV |
| `set_pad` | Change any pad settings |
| `pad_action` | Truncate, normalize, emphasis, or clear a pad |
| `move_pad` | Move or swap pads |
| `write_pattern`, `delete_pattern`, `write_chain` | Patterns and pattern chains |
| `set_project` | Tempo, tempo select, per-bank tempo/volume/protect, project name |
| `set_effect` | Effects on BUS 1-4 and INPUT over MIDI CC: effect number, on/off, CTRL 1-6 |
| `write_file`, `delete_file`, `import_audio` | Any other file on the unit or SD card (`PADCONF.BIN`, pictures, backups…), or audio into `SD:IMPORT` |
| `undo`, `redo`, `changes` | Version control for all of the above |
| `snapshot`, `history`, `save_pattern` | Full project backups into a separate git store; save patterns locally as `.BIN` + `.mid` |

Patterns cross the boundary in one shape, `{ step, pad, velocity, lengthSteps }`, with 16th-note steps and pad labels `A1`..`J16`. What `read_pattern` and `capture_playing` return is what `play_pattern` and `write_pattern` take. Pad settings use the same names in `read_pad`, `set_pad` and `load_sample`, with sample positions in frames (48000 per second). The resource `sp404://guide` (also sent as server instructions) tells the agent the MIDI mapping, what each event means, how changes and undo work, firmware notes, and its limits (for example: it sees pad hits, not audio).

## Version control: undo and redo

Every tool that changes the unit goes through one path:

1. Read the state it's about to touch from the unit (the files, the pad's parameter block, the project settings, the effect values) and commit it to a git repo. If you changed something by hand on the unit since last time, that lands as a `sync:` commit, so nothing you did is lost.
2. Make the change.
3. Read the state back from the unit and commit it.

The before/after pair goes on an **undo stack**. `undo` writes the "before" state back to the unit; `redo` writes the "after" state; both are committed too. The stacks are saved next to the repo, so they survive restarting the server or Claude Code. A new change clears the redo stack, as in any editor.

- The repo is `~/.404-agent/history` (`~/.404-agent/sim-history` for `--fake`, so the simulated unit never mixes with yours). Pads and project settings are stored as readable JSON, so `git log -p` shows "level 127 → 90".
- From the agent: `undo {steps}`, `redo {steps}`, `changes` (stacks + log), `changes {id}` (what one change did).
- From the terminal: `404-agent undo [N]`, `404-agent redo [N]`, `404-agent changes`.
- `snapshot` is still there for full-project backups (including samples), in its own repo.

Limits: effects are set over MIDI and the unit can't report them, so undo only restores effect values that were set through 404-agent. Changes made on the unit itself are recorded when 404-agent next touches that state, not as they happen.

---

## Arch Linux setup

1. **Packages:**
   ```sh
   sudo pacman -S --needed bun git alsa-utils ffmpeg
   ```
   `bun` (≥ 1.3) is in `extra`. `ffmpeg` lets the agent load mp3/flac/aiff and other sample rates, and process audio with filters (48 kHz WAVs and the built-in synth work without it). `alsa-utils` gives you `amidi`/`aconnect`/`arecord` for checking the unit; it isn't needed at runtime.

2. **Serial port permissions (one time).** The unit's serial link is a CDC-ACM device, `/dev/ttyACM*`. On Arch these belong to group **`uucp`** (`dialout` on Debian/Ubuntu). Pick one of these:
   - **Group (simplest):**
     ```sh
     sudo usermod -aG uucp $USER     # then log out and back in; check with: id -nG
     ```
   - **udev rule (only the SP-404MKII, for whoever is logged in at the machine):**
     ```sh
     echo 'SUBSYSTEM=="tty", ATTRS{idVendor}=="0582", ATTRS{idProduct}=="02e7", TAG+="uaccess", SYMLINK+="sp404"' \
       | sudo tee /etc/udev/rules.d/70-sp404mkii.rules
     sudo udevadm control --reload && sudo udevadm trigger
     ```
     After that, `/dev/sp404` points at the unit and you can `404-agent config set port /dev/sp404`.

   If `doctor` finds the port but the device keeps disappearing, or replies with garbage right after you plug it in, check whether ModemManager is probing it (`systemctl status ModemManager`). Stop it, or add `ENV{ID_MM_DEVICE_IGNORE}="1"` to the rule above.

3. **MIDI access.** Pad hits come from the unit's class-compliant USB MIDI, through the ALSA **rawmidi** device. On Arch, systemd-logind automatically gives the user at the local seat access to `/dev/snd/*`. Over SSH (e.g. into a headless box), add yourself to `audio` instead: `sudo usermod -aG audio $USER`. To check:
   ```sh
   amidi -l          # expect a line like: IO  hw:2,0,0  SP-404MKII
   ```
   Only one program can hold a rawmidi port. If 404-agent reports `EBUSY`, close whatever else has it open (a DAW in raw MIDI mode, `amidi --dump`, `a2jmidid`). PipeWire and JACK DAWs that use the ALSA *sequencer* don't block it.

4. **USB audio (optional, not used by 404-agent).** The unit is also a class-compliant USB audio interface. Under PipeWire (`pipewire`, `pipewire-alsa`, `pipewire-pulse`, `wireplumber`) it shows up as an ordinary card, so you can record or resample it in a DAW while your agent works over MIDI and serial. To check, `arecord -l` should list `SP-404MKII`, or run `wpctl status`. Nothing in 404-agent opens the audio device.

## Plug in your 404

1. Plug a USB-C cable **straight into the computer, with no hub** (Roland says a hub breaks the link), then power the 404 on.
2. **On the 404**, turn on pad notes over MIDI, so the agent gets velocity and exact timing: `UTILITY > SYSTEM > MIDI > PAD Note Out: ON`. Keep `MIDI Mode: A` unless you've changed it; otherwise pass `--midi-mode B`.
3. **Check it:**
   ```sh
   bun src/cli.ts doctor
   ```
   You should see a serial port (`/dev/ttyACM0 (Roland SP-404MKII)`) and a MIDI device (`/dev/snd/midiC?D0 [... SP-404MKII]  <- using`). If opening either fails, the error says which fix from [Arch Linux setup](#arch-linux-setup) applies.
4. **Watch it work** without an agent: `bun src/cli.ts watch` prints every pad hit as you play.
5. Connect Claude Code (above) and start playing.

### Command line

The CLI is plumbing for humans. `bun link` puts `404-agent` on your PATH; otherwise use `bun src/cli.ts`.

```sh
404-agent mcp                                     # the MCP server (what Claude Code runs)
404-agent doctor                                  # ports, permissions, firmware
404-agent watch                                   # live event stream in the terminal
404-agent status                                  # current project / bank / pad
404-agent changes                                 # undo/redo stacks of changes made to the unit
404-agent undo [N] / 404-agent redo [N]           # undo or redo the last N changes
404-agent snapshot [--project 3] [--with-samples] # back up a project into ~/.404-agent/projects (git)
404-agent history                                 # git log of your snapshots
404-agent show --pattern A1                       # print a pattern as a step grid
404-agent ls ROLAND/SP-404MKII/PROJECT_01         # browse the unit (SD:… for the SD card)
404-agent audition FILE.BIN --bpm 90              # play a pattern file on the unit
404-agent config set firmware doomos              # persist settings (firmware, port, midi, midiMode)
```

Captured and saved patterns go to `~/.404-agent/patterns/` as `.BIN` (the unit's format) and `.mid`, sounds made or exported to `~/.404-agent/sounds/`, the change history to `~/.404-agent/history/`, and snapshots to `~/.404-agent/projects/`. Set `SP404_AGENT_HOME` to use a different folder.

---

## Try it without the hardware

Every command takes `--fake`, which uses a simulated unit that speaks the same serial protocol and has a demo project, patterns and pad names. `--fake-play` adds a simulated player: a boom-bap loop at a fixed velocity, with the hi-hats about 18 ms early.

```sh
bun run demo                                          # watch the simulated player for 15 s
bun src/cli.ts mcp --fake --fake-play                 # the MCP server on the simulated unit
bun src/cli.ts snapshot --fake && bun src/cli.ts history
bun run check                                         # typecheck + tests
```

### With the DM-404 emulator

[DM-404](https://github.com/nickpetty/dm-404) boots Roland's real 5.52 (or DOOM OS) `APP1` in QEMU and exposes the unit's CDC serial port over USB/IP (`-M …,usbip=ID`):

- **Serial:** attach it with `sudo usbip attach -r <host> -b <busid>`. It shows up as `/dev/ttyACM*` with the same `0582:02E7` IDs, so `404-agent doctor` finds it.
- **MIDI:** DM-404's MIDI port is an ALSA-sequencer port named "DM-404", not a rawmidi device. Bridge it with `sudo modprobe snd-virmidi`, then `aconnect "DM-404" "Virtual Raw MIDI 1-0"`, and pass `--midi /dev/snd/midiC<card>D0`.
- **Not emulated:** DM-404 does not emulate the unit's USB audio/MIDI chip (the BMC), so MIDI behaviour there is the emulator's, not Roland's.

---

## DOOM OS

[DOOM OS](https://github.com/klangfeld-labs/doom-os) (Klangfeld Labs; 0.7.4 is the current version) is a binary patch to stock 5.52 `APP1`. Here is what I could establish about how it affects 404-agent, as of 2026-12-27:

| Area | Under DOOM OS | Evidence |
|---|---|---|
| USB serial protocol (the official app's link) | **Unchanged as far as anyone has seen.** The 0.7.3 changelog says "Using the EXIT button in the Roland SP-404MKII app works again", so the Roland app's serial session is meant to keep working. DOOM OS runs as a shadow OS on top of stock, and all stock functions stay. | DOOM OS CHANGELOG/README |
| USB audio / USB MIDI | **Probably unchanged.** These belong to the BMC DSP chip, whose firmware (`APP0`) DOOM OS doesn't touch. DOOM OS documents no MIDI behaviour at all, so whether its own sequencer sends notes or clock is unknown. | 404Lab `knowledge/notes/midi.md`; DM-404 notes |
| Project files | **Extra data.** DOOM OS stores instruments, EQ and parameter locks with each project and carries them through export, import and backup. The file names and format aren't documented. | DOOM OS 0.7.3 changelog, manual |
| Pattern files | Stock `PTN*.BIN` patterns still exist, but DOOM OS keeps its own per-track data alongside them. Overwriting a pattern behind DOOM OS's back is untested. | inference |

How 404-agent handles this:

- **Live events and playing** work the same way, because they go over MIDI (or serial status as a fallback).
- **The agent is told** the firmware mode, and gets DOOM OS's documented shortcuts in `sp404://guide`, with an instruction to cite only those.
- **Snapshots** keep every file in the project folder byte for byte, including files stock firmware doesn't write. They're listed as "Non-stock data" and not interpreted.
- **Pattern writes under DOOM OS** go through like any other change, but the agent is told that DOOM OS keeps its own per-track data and that the result is untested, so check what the unit does and undo if it misbehaves.
- **Auto-detection:** `--firmware auto` (the default) treats any non-stock project data as a sign of DOOM OS. It can't prove the unit runs stock. `doctor --hash-card` identifies an `SP404MKII_APP1.bin` left on the SD card (stock 5.52 or DOOM OS 0.7.4) by its SHA-256. That tells you what's on the card, not necessarily what's flashed.

---

## Safety

- **The one hard block: firmware and bootloader files.** Never written or deleted, by any tool: `SP404MKII_APP*` (including the `APP1W`/`APP0W` "whole flash" names that can erase the loader), `MIRXRT1060*`, `QSPI.bin`, `_rec.bin`, `_norm.bin`, `FCTRY/`, any `.bin` in the SD card's root, and `.upd`/`.hex`/`.elf`/`.srec`/`.svd` anywhere on it. That's brick risk, not production.
- **Everything else is the agent's to change, with version control instead of a switch.** See [Version control](#version-control-undo-and-redo).
- **Project switching:** pad and project-settings commands act on the current project, so a change to another project switches there and back. Files the unit caches (patterns, chains, `PADCONF.BIN`, pictures) in the current project are written by switching away and back so the unit reloads them. Playback stops for a moment either way.
- **Closing the port:** the port closes only 3 s after the last message, because closing it mid-session while pads are being hit can freeze the unit (reported by sp404-drive's author).

## What still needs a real unit

Everything is tested against a protocol model built from the reverse-engineering notes below, and against Claude Code connected to the simulated unit. These still need checking on hardware:

1. That the serial status poll and pad-hit fallback behave as modelled (position restarts on re-hit).
2. MIDI mode B note numbers. The manual's chart is internally inconsistent (its E16 = 91 example), so 404-agent follows its formula.
3. Under DOOM OS: whether the serial session and PAD Note Out behave the same inside the DOOM OS screens, and what its project data files are called.
4. Writing a pattern generated from scratch. The layout copies the unit's own recordings, as SparkyMK2 does, but nobody has yet confirmed the unit accepts a from-scratch file.
5. Whether the unit sends MIDI clock and start/stop over USB (`MIDI Sync Out`). If it does, the agent gets them as tempo and `transport` events; if not, tempo is estimated from your playing.
6. That the unit ignores pad notes it receives when deciding what to send back (the simulated unit doesn't echo them).
7. **Full control** follows SparkyMK2's captures of the official app on 5.52, but these sequences have only run against the simulated unit: loading a sample onto a pad (prepare, write the `.SMP`, send the pad block, commit), the defaults for a fresh pad, restoring a pad by re-importing its old sample on undo, truncate/normalize/emphasis/move, and the effect CCs. If the unit reports an error, the tool says so, and whatever did change is already in the history and can be undone.

## How it works

```
src/mcp/        MCP server: tools, the sp404://guide resource, starter prompts
src/live/       LiveSession (owns the serial + MIDI link, event timeline, playback), device opening, event log
src/analysis/   groove measurements: tempo, grid timing, swing, dynamics, repetition, transcription
src/protocol/   serial framing (0x12/0x13), 5-septet ints, file API (channel 6), status/control (channel 5)
src/device/     Sp404Client (file API, pad/project commands, keep-alive poll), Linux serial transport,
                firmware-only write guard, firmware identification, FakeSp404 (simulated unit + player)
src/history/    version control: git mirror of touched unit state, undo/redo stacks, restore-to-unit
src/audio/      WAV/SMP conversion, ffmpeg decode/filters, the built-in synth
src/formats/    PTN patterns, step notation, pad blocks, project settings, PADCONF, chains, SMP, SMF, grids
src/midi/       rawmidi I/O, MIDI parser, pad<->note maps (modes A/B), pattern playback
src/projects/   snapshot store (git)
```

## Sources

- Protocol, file formats, pad parameters and pad/project commands: [SparkyMK2](https://github.com/TuscanPL/SparkyMK2) `docs/re/` (01-transport, 02-files, 03-parameters, 04-patterns). This is an independent TypeScript implementation written from those notes; no code was copied.
- MIDI chart summary, including the effect CCs: [404Lab](https://github.com/jjjadeRRR/404Lab) `knowledge/notes/midi.md`
- DOOM OS changelog, manual and checksums: [klangfeld-labs/doom-os](https://github.com/klangfeld-labs/doom-os)
- Emulator: [DM-404](https://github.com/nickpetty/dm-404)
- Other SP-404MKII firmware notes: [austinatchley/sp404-firmware-notes](https://github.com/austinatchley/sp404-firmware-notes)
- [Model Context Protocol](https://modelcontextprotocol.io) TypeScript SDK

This repository contains no Roland firmware and no DOOM OS code or binaries. It only stores the published SHA-256 checksums so it can *identify* an `APP1.bin` you already have.

## License

[MIT](LICENSE). SP-404 and SP-404MKII are trademarks of Roland Corporation. DOOM OS is by Klangfeld Labs and has its own licence. This project isn't affiliated with either.
