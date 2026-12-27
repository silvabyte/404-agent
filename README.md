# 404-agent

An AI co-producer and practice coach for the **Roland SP-404MKII**. It talks to the unit over its USB-C cable:

- **Coach** (`coach`): watches your pad hits live while you play and gives short tips on timing (rushing, dragging, loose), per-pad flams, swing, dynamics and loop ruts. Tips can come from built-in rules, from Claude, or both. When you stop, it saves the session, transcribes what you just played into a pattern, and can review the session afterwards (`review`).
- **Git for projects** (`snapshot`, `history`): pulls a project off the unit into a local git repo, without writing anything to the unit. Patterns are rendered as step grids next to the raw files, so `git log -p` reads like a drum-machine diff.
- **Pattern generation** (`generate`): describe a groove in words and Claude writes a pattern using your project's own pad names. You can also generate Euclidean rhythms offline. You can audition the result on the unit over USB MIDI, save it as `.BIN` + `.mid`, or (if you opt in) write it into a pattern slot.

It works with **stock firmware 5.52** and with **DOOM OS**. See [DOOM OS](#doom-os) below.

It **never flashes firmware or writes firmware files**, whatever flags you pass. Every other write to the unit is opt-in (see [Safety](#safety)).

**Platform: Linux, Arch first.** It is developed and tested on Arch Linux. It should work on any Linux with `stty` (coreutils), sysfs and ALSA, and the notes below include the Debian/Ubuntu equivalents. It has no native dependencies: the serial port goes through `stty` and `/dev/ttyACM*`, and MIDI goes through ALSA rawmidi devices (`/dev/snd/midiC*D*`). macOS and Windows aren't supported for real hardware, but `--fake` (the simulated unit) runs anywhere Bun does.

---

## Arch Linux setup

1. **Packages:**
   ```sh
   sudo pacman -S --needed bun git alsa-utils
   ```
   `bun` (≥ 1.3) is in `extra`. `alsa-utils` gives you `amidi`/`aconnect`/`arecord` for checking the unit. It isn't required at runtime.

2. **Serial port permissions (one time).** The unit's serial link is a CDC-ACM device, `/dev/ttyACM*`. On Arch these are owned by group **`uucp`** (`dialout` on Debian/Ubuntu). Pick one of these:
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

   If `doctor` finds the port but the device keeps disappearing or replies with garbage right after you plug it in, check whether ModemManager is probing it (`systemctl status ModemManager`). Stop it, or add `ENV{ID_MM_DEVICE_IGNORE}="1"` to the rule above.

3. **MIDI access.** The coach reads pad hits from the unit's class-compliant USB MIDI through the ALSA **rawmidi** device. On Arch, systemd-logind gives the user at the local seat access to `/dev/snd/*` automatically. Over SSH (e.g. into a headless box), add yourself to `audio` instead: `sudo usermod -aG audio $USER`. To check:
   ```sh
   amidi -l          # expect a line like: IO  hw:2,0,0  SP-404MKII
   ```
   Only one program can hold a rawmidi port. If `404-agent` reports `EBUSY`, close whatever else has it open (a DAW in raw MIDI mode, `amidi --dump`, `a2jmidid`). PipeWire and JACK DAWs that use the ALSA *sequencer* don't block it.

4. **USB audio (optional, not used by 404-agent).** The unit is also a class-compliant USB audio interface. Under PipeWire (`pipewire`, `pipewire-alsa`, `pipewire-pulse`, `wireplumber`) it shows up as an ordinary card, so you can record or resample it in a DAW while 404-agent coaches over MIDI. To check: `arecord -l` lists `SP-404MKII`, or run `wpctl status`. If you use the unit as your audio interface, select its profile in `pavucontrol`/`wpctl`. Nothing in 404-agent opens the audio device, so it won't fight your DAW for it.

## Plug in your 404 and run it

1. **Install:**
   ```sh
   git clone https://github.com/silvabyte/404-agent.git
   cd 404-agent
   bun install
   bun link            # puts `404-agent` on your PATH (or use: bun src/cli.ts …)
   ```
2. **Connect.** Plug a USB-C cable **straight into the computer, with no hub**. Roland says a hub breaks the link. Then power the 404 on.
3. **On the 404**, turn on pad notes over MIDI so the coach gets velocity and exact timing:
   `UTILITY > SYSTEM > MIDI > PAD Note Out: ON` (keep `MIDI Mode: A` unless you've changed it; otherwise pass `--midi-mode B`).
4. **Check it:**
   ```sh
   404-agent doctor
   ```
   You should see a serial port (`/dev/ttyACM0 (Roland SP-404MKII)`) and a MIDI device (`/dev/snd/midiC?D0 [... SP-404MKII]  <- using`). If opening either one fails, the error says which permission or busy-port fix from [Arch Linux setup](#arch-linux-setup) applies.
5. **Tell it what firmware you run** (affects tips and write safety):
   ```sh
   404-agent config set firmware doomos     # or: stock
   ```
6. **Play:**
   ```sh
   404-agent coach                 # built-in coach
   404-agent coach --llm           # + Claude tips every ~30 s (needs Claude credentials, below)
   ```
   Ctrl-C ends the session. It prints and saves what you played, and tells you how to replay or review it:
   ```sh
   404-agent review ~/.404-agent/sessions/<file>.jsonl --llm
   ```

### Everything else

```sh
404-agent status                                  # current project / bank / pad
404-agent snapshot                                # back up the current project into ~/.404-agent/projects (git)
404-agent snapshot --project 3 --with-samples     # include the .SMP audio too (slow over serial)
404-agent history                                 # git log of your snapshots
404-agent show --pattern A1                       # print a pattern as a step grid
404-agent ls ROLAND/SP-404MKII/PROJECT_01         # browse the unit (SD:… for the SD card)
404-agent generate "dusty boom bap, ghost snares, 2 bars" --audition
404-agent generate --euclid "A1:4,A3:7,A2:2:4" --bars 2 --audition
404-agent generate "half-time trap hats" --write A12 --allow-writes   # stock firmware only, see Safety
404-agent audition ~/.404-agent/patterns/capture-….BIN --bpm 90
```

Generated patterns and captures are saved in `~/.404-agent/patterns/` as `.BIN` (the unit's pattern format) and `.mid` (for a DAW). Set `SP404_AGENT_HOME` to use a different folder.

### Claude credentials

Only `coach --llm`, `review --llm` and `generate "<prompt>"` need Claude. Run `ant auth login` (the Anthropic CLI's browser sign-in), or `export ANTHROPIC_API_KEY=…`. The default model is `claude-opus-5-5`; override it with `SP404_AGENT_MODEL`. Server-side refusal fallbacks are on. The live coach uses low effort to keep latency down, and it sends Claude only pad-hit statistics and pad names, never audio.

---

## Try it without the hardware

Every command takes `--fake`, which uses a simulated unit that speaks the same serial protocol, with a demo project, patterns and pad names:

```sh
bun run demo                                          # simulated player + coach, DOOM OS mode, 30 s
bun src/cli.ts coach --fake --fake-play --firmware stock
bun src/cli.ts snapshot --fake && bun src/cli.ts history
bun src/cli.ts generate --fake --euclid "A1:4,A3:8" --write A5 --allow-writes --firmware stock
bun run check                                         # typecheck + tests
```

The simulated player plays a boom-bap loop at a fixed velocity and rushes its hi-hats by about 18 ms. The coach should call out both.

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
| USB audio / USB MIDI | **Probably unchanged.** These belong to the BMC DSP chip, whose firmware (`APP0`) DOOM OS doesn't touch. DOOM OS documents no MIDI behaviour at all, so whether DOOM OS's own sequencer sends notes or clock is unknown. | 404Lab `knowledge/notes/midi.md`; DM-404 notes |
| Project files | **Extra data.** DOOM OS stores instruments, EQ and parameter locks with each project and carries them through export, import and backup. The file names and format aren't documented. | DOOM OS 0.7.3 changelog, manual |
| Pattern files | Stock `PTN*.BIN` patterns still exist, but DOOM OS keeps its own per-track data alongside them. Overwriting a pattern behind DOOM OS's back is untested. | inference |

How 404-agent handles this:

- **Coaching:** works the same way, because it uses MIDI pad notes (or serial status as a fallback). In DOOM OS mode the tips use DOOM OS's own shortcuts: SHIFT + pad 1 for fixed velocity, SHIFT + pad 9 for the metronome, and the pattern tools. Claude is only given shortcuts from that list.
- **Snapshots:** keep every file in the project folder byte for byte, including files stock firmware doesn't write. The snapshot README lists those as "Non-stock data" and does not try to interpret them.
- **Pattern writes:** **refused under DOOM OS by default.** Audition over MIDI, or use the `.mid`, instead. `--doomos-pattern-writes` overrides this if you want to try it on a project you've backed up.
- **Auto-detection:** `--firmware auto` (the default) treats any non-stock project data as a sign of DOOM OS. It can't prove the unit runs stock, so in auto mode pattern writes need an explicit `--firmware stock`. `doctor --hash-card` identifies an `SP404MKII_APP1.bin` left on the SD card (stock 5.52 or DOOM OS 0.7.4) by its SHA-256. That tells you what's on the card, not necessarily what's flashed.

---

## Safety

- **Never written, whatever the flags:** `SP404MKII_APP*` (including the `APP1W`/`APP0W` "whole flash" names that can erase the loader), `MIRXRT1060*`, `QSPI.bin`, `_rec.bin`, `_norm.bin`, `FCTRY/`, and any `.bin`/`.upd`/`.hex` on the SD card.
- **Writes are off by default.** `--allow-writes` enables only these files:
  - project patterns: `PROJECT_01-16/PTN/PTNnnnnn.BIN`
  - pattern chains: `PATTERNCHAIN_nn.CHN`
  - audio files in `SD:IMPORT/`, which shows up in the unit's own IMPORT browser
- **Never written by 404-agent:** `PADCONF.BIN` and the `.SMP` samples.
- **Live pattern writes:** to make the unit hear a new pattern in the current project, 404-agent switches to another project, writes the file, and switches back. Playback stops for a moment. Snapshot first.
- **Closing the port:** the port closes only 3 s after the last message, because closing it mid-session while pads are being hit can freeze the unit (reported by sp404-drive's author).

## What still needs a real unit

Everything is unit-tested against a protocol model built from the reverse-engineering notes below. These still need checking on hardware:

1. That the serial status poll and pad-hit fallback behave as modelled (position restarts on re-hit).
2. MIDI mode B note numbers. The manual's chart is internally inconsistent (its E16 = 91 example), so 404-agent follows its formula.
3. Under DOOM OS: whether the serial session and PAD Note Out behave the same inside the DOOM OS screens, and what its project data files are called.
4. Writing a pattern generated from scratch. The layout copies the unit's own recordings, as SparkyMK2 does, but nobody has yet confirmed the unit accepts a from-scratch file.
5. Whether the unit sends MIDI clock over USB (`MIDI Sync Out`). If it does, the coach uses it for tempo and downbeat; if not, it estimates tempo from your playing or uses `--bpm`.

## How it works

```
src/protocol/   serial framing (0x12/0x13), 5-septet ints, file API (channel 6), status/control (channel 5)
src/device/     Sp404Client (serialised requests + keep-alive poll), Linux serial transport, write guard,
                firmware identification, FakeSp404 (simulated unit)
src/formats/    PTN patterns (byte-exact parse/serialise, recording-style builder), PADCONF, chains, SMP, SMF, grids
src/midi/       rawmidi I/O, MIDI parser, pad<->note maps (modes A/B), audition player
src/coach/      timing/swing/dynamics analysis, rule-based Coach, Claude tips and reviews
src/projects/   snapshot store (git)
src/agent/      Claude structured-output client, pattern generation (Claude / Euclidean)
```

## Sources

- Protocol and file formats: [SparkyMK2](https://github.com/TuscanPL/SparkyMK2) `docs/re/`. This is an independent TypeScript implementation written from those notes; no code was copied.
- MIDI chart summary: [404Lab](https://github.com/jjjadeRRR/404Lab) `knowledge/notes/midi.md`
- DOOM OS changelog, manual and checksums: [klangfeld-labs/doom-os](https://github.com/klangfeld-labs/doom-os)
- Emulator: [DM-404](https://github.com/nickpetty/dm-404)
- Other SP-404MKII firmware notes: [austinatchley/sp404-firmware-notes](https://github.com/austinatchley/sp404-firmware-notes)

This repository contains no Roland firmware and no DOOM OS code or binaries. It only stores the published SHA-256 checksums so it can *identify* an `APP1.bin` you already have.

## License

[MIT](LICENSE). SP-404 and SP-404MKII are trademarks of Roland Corporation. DOOM OS is by Klangfeld Labs and has its own licence. This project isn't affiliated with either.
