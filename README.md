# 404-agent

A live connection between a **Roland SP-404MKII** and the AI agent you already use, such as **Claude Code**, over the [Model Context Protocol](https://modelcontextprotocol.io) (MCP).

404-agent has no agent of its own. It gives your agent eyes, ears and hands on the unit over its USB-C cable:

- **See** what you play as it happens: pad hits with velocity, knobs/CC, transport, project and bank changes.
- **Measure** it: tempo, timing against the grid, swing, per-pad flams, dynamics, repeated phrases, plus a step-grid transcription.
- **Play** the unit: hit pads, play patterns, send MIDI.
- **Read** projects, pad names and patterns, and back projects up to a local git repo.
- **Write** patterns and import audio, but only if *you* start it with `--allow-writes`.

Coaching, jamming, teaching, producing and automating aren't modes. They're things you ask your agent to do with those tools: "watch me play and tell me if I'm rushing", "answer my beat with a fill on the vocal chops", "teach me ghost notes", "write a half-time variation of A1 and play it", "back up this project, then put the take I just played into slot A12".

It works with **stock firmware 5.52** and with **DOOM OS** (see [DOOM OS](#doom-os)). It **never writes firmware**, whatever flags you pass (see [Safety](#safety)).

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
   To let the agent write patterns and import audio, add `--allow-writes` to that line (re-add it with `claude mcp remove sp404 -s user` first). The agent can't turn writes on by itself.

Check with `claude mcp list`, or `/mcp` inside Claude Code. The server starts even if the unit is off or unplugged, and it connects when the unit appears.

**Starter prompts.** The server ships four starter prompts. In Claude Code they show up as slash commands: `/mcp__sp404__jam`, `/mcp__sp404__coach`, `/mcp__sp404__teach` and `/mcp__sp404__produce`, each with an optional focus. They're just a first message; say whatever you like instead.

**Other MCP clients.** Any client that runs stdio servers works. The config is:
```json
{ "mcpServers": { "sp404": { "command": "bun", "args": ["/path/to/404-agent/src/cli.ts", "mcp", "--firmware", "stock"] } } }
```

### What the agent gets

| Tool | What it does |
|---|---|
| `status` | What's connected (serial, MIDI, simulated?), firmware mode, current project/bank/pad, project tempo, whether writes are on, what's playing, the event cursor |
| `events` | The live timeline. Pass `since` (the last cursor) to get only new events. Set `waitMs` to long-poll, so the call returns as soon as you hit something |
| `analyze_playing` | Measurements over the last N seconds: tempo (MIDI clock, given, or estimated), offset and spread against a swing-aware 16th grid, swing %, per-pad timing and the pad furthest off the rest, velocities, repeated phrases, a quantised transcription. Numbers only |
| `capture_playing` | Turn the last N seconds into a pattern: saved locally as `.BIN` + `.mid`, returned as editable step notes |
| `trigger_pads` | Hit pads on the unit now, or at offsets in ms |
| `play_pattern` / `stop_playback` | Play step notes, a slot from the unit, or a local `.BIN` over MIDI, in the background |
| `send_midi` | Note on/off, CC, program change, start/stop/continue |
| `project`, `read_pattern`, `list_files` | Read project settings, pad names, patterns (as step notes + grid) and files |
| `select_project` | Switch the unit's project |
| `snapshot`, `history` | Back a project up into the local git store and show its log |
| `save_pattern` | Save step notes locally as `.BIN` + `.mid` |
| `write_pattern`, `import_audio` | Write a pattern slot on the unit, or copy audio into `SD:IMPORT`. Only with `--allow-writes` |

Patterns cross the boundary in one shape, `{ step, pad, velocity, lengthSteps }`, with 16th-note steps and pad labels `A1`..`J16`. What `read_pattern` and `capture_playing` return is what `play_pattern` and `write_pattern` take. The resource `sp404://guide` (also sent as server instructions) tells the agent the MIDI mapping, what each event means, the write rules, firmware notes, and its limits (for example: it sees pad hits, not audio).

---

## Arch Linux setup

1. **Packages:**
   ```sh
   sudo pacman -S --needed bun git alsa-utils
   ```
   `bun` (≥ 1.3) is in `extra`. `alsa-utils` gives you `amidi`/`aconnect`/`arecord` for checking the unit; it isn't needed at runtime.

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
404-agent snapshot [--project 3] [--with-samples] # back up a project into ~/.404-agent/projects (git)
404-agent history                                 # git log of your snapshots
404-agent show --pattern A1                       # print a pattern as a step grid
404-agent ls ROLAND/SP-404MKII/PROJECT_01         # browse the unit (SD:… for the SD card)
404-agent audition FILE.BIN --bpm 90              # play a pattern file on the unit
404-agent config set firmware doomos              # persist settings (firmware, port, midi, midiMode)
```

Captured and saved patterns go to `~/.404-agent/patterns/` as `.BIN` (the unit's format) and `.mid`, and snapshots go to `~/.404-agent/projects/`. Set `SP404_AGENT_HOME` to use a different folder.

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
- **Pattern writes are refused under DOOM OS by default**, even with `--allow-writes`. Playing patterns over MIDI and saving `.mid` files still work. `--doomos-pattern-writes` overrides this if you want to try it on a project you've backed up.
- **Auto-detection:** `--firmware auto` (the default) treats any non-stock project data as a sign of DOOM OS. It can't prove the unit runs stock, so in auto mode pattern writes need an explicit `--firmware stock`. `doctor --hash-card` identifies an `SP404MKII_APP1.bin` left on the SD card (stock 5.52 or DOOM OS 0.7.4) by its SHA-256. That tells you what's on the card, not necessarily what's flashed.

---

## Safety

- **Never written, whatever the flags:** `SP404MKII_APP*` (including the `APP1W`/`APP0W` "whole flash" names that can erase the loader), `MIRXRT1060*`, `QSPI.bin`, `_rec.bin`, `_norm.bin`, `FCTRY/`, and any `.bin`/`.upd`/`.hex` on the SD card.
- **Writes are off by default, and only you can turn them on.** The flag is part of the command that starts the server; no tool call can change it. With `--allow-writes`, only these files can be written:
  - project patterns: `PROJECT_01-16/PTN/PTNnnnnn.BIN`
  - pattern chains: `PATTERNCHAIN_nn.CHN`
  - audio files in `SD:IMPORT/`, which shows up in the unit's own IMPORT browser
- **Never written by 404-agent:** `PADCONF.BIN` and the `.SMP` samples.
- **Everything else the agent does is non-destructive:** it plays pads and patterns, sends MIDI, switches projects, and reads files.
- **Live pattern writes:** to make the unit hear a new pattern in the current project, 404-agent switches to another project, writes the file, and switches back. Playback stops for a moment. The agent is told to snapshot first.
- **Closing the port:** the port closes only 3 s after the last message, because closing it mid-session while pads are being hit can freeze the unit (reported by sp404-drive's author).

## What still needs a real unit

Everything is tested against a protocol model built from the reverse-engineering notes below, and against Claude Code connected to the simulated unit. These still need checking on hardware:

1. That the serial status poll and pad-hit fallback behave as modelled (position restarts on re-hit).
2. MIDI mode B note numbers. The manual's chart is internally inconsistent (its E16 = 91 example), so 404-agent follows its formula.
3. Under DOOM OS: whether the serial session and PAD Note Out behave the same inside the DOOM OS screens, and what its project data files are called.
4. Writing a pattern generated from scratch. The layout copies the unit's own recordings, as SparkyMK2 does, but nobody has yet confirmed the unit accepts a from-scratch file.
5. Whether the unit sends MIDI clock and start/stop over USB (`MIDI Sync Out`). If it does, the agent gets them as tempo and `transport` events; if not, tempo is estimated from your playing.
6. That the unit ignores pad notes it receives when deciding what to send back (the simulated unit doesn't echo them).

## How it works

```
src/mcp/        MCP server: tools, the sp404://guide resource, starter prompts
src/live/       LiveSession (owns the serial + MIDI link, event timeline, playback), device opening, event log
src/analysis/   groove measurements: tempo, grid timing, swing, dynamics, repetition, transcription
src/protocol/   serial framing (0x12/0x13), 5-septet ints, file API (channel 6), status/control (channel 5)
src/device/     Sp404Client (serialised requests + keep-alive poll), Linux serial transport, write guard,
                firmware identification, FakeSp404 (simulated unit + simulated player)
src/formats/    PTN patterns (byte-exact parse/serialise), step notation, PADCONF, chains, SMP, SMF, grids
src/midi/       rawmidi I/O, MIDI parser, pad<->note maps (modes A/B), pattern playback
src/projects/   snapshot store (git)
```

## Sources

- Protocol and file formats: [SparkyMK2](https://github.com/TuscanPL/SparkyMK2) `docs/re/`. This is an independent TypeScript implementation written from those notes; no code was copied.
- MIDI chart summary: [404Lab](https://github.com/jjjadeRRR/404Lab) `knowledge/notes/midi.md`
- DOOM OS changelog, manual and checksums: [klangfeld-labs/doom-os](https://github.com/klangfeld-labs/doom-os)
- Emulator: [DM-404](https://github.com/nickpetty/dm-404)
- Other SP-404MKII firmware notes: [austinatchley/sp404-firmware-notes](https://github.com/austinatchley/sp404-firmware-notes)
- [Model Context Protocol](https://modelcontextprotocol.io) TypeScript SDK

This repository contains no Roland firmware and no DOOM OS code or binaries. It only stores the published SHA-256 checksums so it can *identify* an `APP1.bin` you already have.

## License

[MIT](LICENSE). SP-404 and SP-404MKII are trademarks of Roland Corporation. DOOM OS is by Klangfeld Labs and has its own licence. This project isn't affiliated with either.
