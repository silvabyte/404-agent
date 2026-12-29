# 404-agent

Connect Claude Code, OpenCode or any MCP client to a **Roland SP-404MKII** over USB. Your agent can then watch you play, drill you, play the unit, make and chop sounds, and change anything on it. Every change can be undone.

Works with stock firmware 5.52 and with DOOM OS. Runs on Linux (Arch first).

## Try it without a 404

```sh
sudo pacman -S --needed bun git ffmpeg
git clone https://github.com/silvabyte/404-agent.git && cd 404-agent && bun install
bun src/cli.ts setup claude --fake --fake-play     # or: setup opencode
```

Run the command it prints (Claude Code) or paste the config into `~/.config/opencode/opencode.json` (OpenCode). Then start your agent and ask: *"Use sp404-sim: what am I playing, and is anything off?"* The simulated unit plays a beat with rushed hi-hats.

## Use your 404

1. **Let your user open the unit's serial port** (one time, then log out and back in):
   ```sh
   sudo usermod -aG uucp $USER
   ```
2. **Plug the 404 straight into the computer** with USB-C. Don't use a hub. Then power it on.
3. **On the 404, turn on pad notes:** `UTILITY > SYSTEM > MIDI > PAD Note Out: ON`.
4. **Check it:**
   ```sh
   bun src/cli.ts doctor
   ```
   You should see a serial port and a MIDI device marked `<- using`. If not, see [Troubleshooting](#troubleshooting).
5. **Connect your agent:**
   ```sh
   bun src/cli.ts setup claude --firmware doomos     # or: setup opencode; --firmware stock
   ```
   Run what it prints, or paste it into your OpenCode config.
6. Start your agent and play.

If you added `sp404` with `--allow-writes` before, remove it (`claude mcp remove sp404 -s user`) and add it again. That flag is gone.

## What to ask

- "Watch me play and tell me if I'm rushing."
- "Drill me on pattern A1 and score each take."
- "Count me in with the rim on A4 and tell me if I'm early or late."
- "Make a dusty 808 kick on A5 and tune it down two semitones."
- "Chop the loop on B1 at the hits into 8 and put SX Reverb on bus 3."
- "Load every sample in ~/kits/dusty onto bank C."
- "Write a half-time variation of pattern A1 and play it."
- "That was worse. Undo it."

Ready-made first messages: `jam`, `coach`, `practice`, `teach` and `produce`. In Claude Code type `/mcp__sp404__jam`; in OpenCode, `/sp404:jam`. Add a focus after it, e.g. `/sp404:teach ghost notes`.

## Undo

Every change is saved to a local git repo before and after, so you can undo it, even after a restart.

- Ask the agent to undo or redo, or run `404-agent undo [N]`, `404-agent redo [N]` or `404-agent changes`.
- The history lives in `~/.404-agent/history`. The simulated unit keeps its own state and history in `~/.404-agent/sim-*`; `404-agent sim-reset` starts it over. An agent and `404-agent call` running side by side share it, like a real unit.
- Changes you make on the unit by hand are saved the next time 404-agent touches that state.
- Effects: undo can only restore values the agent set. The unit can't report its effect settings.

## Safety

404-agent never writes or deletes firmware or bootloader files (`SP404MKII_APP*`, `QSPI.bin`, factory images and similar). Everything else is fair game, with undo.

## DOOM OS

Use `--firmware doomos`. Pad hits, playing, reading and backups work the same as on stock.

DOOM OS keeps its own data for each project. Snapshots keep that data as is. Nobody has tested how DOOM OS reacts when a pattern is changed outside it, so the agent checks with you after writing one. If something looks wrong, undo.

## Not yet tested on a real unit

All of this has run against the simulated unit only. If the real unit reports an error, the tool says so, and you can undo.

- Loading samples, pad edits (truncate, normalize, move, chop points) and effect changes. Effect numbers come from Roland's manual.
- Writing a pattern made from scratch
- MIDI clock from the unit, MIDI mode B, and pad hits while you're in the DOOM OS screens

## Troubleshooting

| Problem | Fix |
|---|---|
| `doctor` finds no serial port | Plug in without a hub and power the unit on. |
| Permission denied on `/dev/ttyACM*` | `sudo usermod -aG uucp $USER`, then log in again. |
| The port keeps disappearing | ModemManager is probing it. Stop it: `sudo systemctl disable --now ModemManager`. |
| No MIDI device | Check `amidi -l` lists the SP-404MKII. Over SSH, run `sudo usermod -aG audio $USER`. |
| MIDI port `EBUSY` | Close the other program using it (a DAW in raw MIDI mode, `amidi --dump`, `a2jmidid`). |
| No velocity on pad hits | Turn on PAD Note Out (step 3). |
| Your 404 uses MIDI Mode B | Add `--midi-mode B`. |
| Loading mp3/flac fails | `sudo pacman -S ffmpeg`. |

Prefer a udev rule over the `uucp` group? This one gives the logged-in user access and adds `/dev/sp404`:

```sh
echo 'SUBSYSTEM=="tty", ATTRS{idVendor}=="0582", ATTRS{idProduct}=="02e7", TAG+="uaccess", SYMLINK+="sp404"' \
  | sudo tee /etc/udev/rules.d/70-sp404mkii.rules
sudo udevadm control --reload && sudo udevadm trigger
```

## Command line

Run `bun link` to get `404-agent` on your PATH, or use `bun src/cli.ts`. Add `--fake` to any command to use the simulated unit.

```sh
404-agent doctor              # find the unit and check access
404-agent setup opencode      # print the config for your agent (claude, opencode, json)
404-agent watch               # print pad hits as you play
404-agent status              # current project, bank and pad
404-agent changes             # list changes you can undo
404-agent undo [N]            # undo the last N changes
404-agent redo [N]            # redo them
404-agent snapshot            # back up the current project to ~/.404-agent/projects
404-agent show --pattern A1   # print a pattern as a step grid
404-agent ls                  # browse the unit's files (SD: for the card)
404-agent config set firmware doomos   # save a setting
404-agent sim-reset           # start the simulated unit over
```

Files go to `~/.404-agent/` (set `SP404_AGENT_HOME` to change it).

## Scripts

Every tool your agent gets also runs from the shell, with the same undo:

```sh
404-agent tools                                  # list them
404-agent tools chop_pad                         # what one takes
404-agent call set_effect '{"target":"bus1","effect":"Lo-fi","on":true}'
404-agent call load_kit '{"folder":"/home/me/kits/dusty","startPad":"C1"}'
echo '{"seconds":8}' | 404-agent call analyze_playing -
```

`call` prints the result and exits 1 if the tool failed. Add `--json` for the raw MCP result. `play_pattern` plays to the end before `call` exits (Ctrl-C stops it), and long listens show a countdown on the terminal.

## Other MCP clients

`404-agent setup json` prints the usual `mcpServers` block. In OpenCode, tools show up as `sp404_<tool>` and the guide is the `sp404://guide` resource.

## Development

```sh
bun run check   # typecheck and tests
bun run demo    # watch the simulated player for 15 s
```

The [DM-404](https://github.com/nickpetty/dm-404) emulator can also stand in for a unit. Attach its serial port with `usbip`. Bridge its MIDI with `snd-virmidi` and `aconnect`, then pass `--midi /dev/snd/midiC<card>D0`.

```
src/mcp/        MCP tools, the sp404://guide resource, starter prompts, in-process client for `call`
src/live/       the live session: serial + MIDI link, events, playback
src/analysis/   timing, swing and dynamics; practice drills; sample transients and tempo
src/protocol/   the unit's serial protocol
src/device/     unit client, serial transport, firmware write guard, simulated unit
src/history/    git-backed undo and redo
src/audio/      WAV/SMP conversion, ffmpeg, built-in synth
src/formats/    patterns, pads, project settings and other file formats
src/midi/       MIDI I/O and pad-to-note maps
src/projects/   project snapshots
```

## Sources

- Serial protocol and file formats: [SparkyMK2](https://github.com/TuscanPL/SparkyMK2) `docs/re/`. Written independently from those notes; no code was copied.
- MIDI chart and effect CCs: [404Lab](https://github.com/jjjadeRRR/404Lab) `knowledge/notes/midi.md`
- Effect numbers: Roland SP-404MKII Reference Manual 5.50, pp. 157-160. CTRL 1-3 names: [DM-404](https://github.com/nickpetty/dm-404) `core/fx/fxparams.h`
- DOOM OS: [klangfeld-labs/doom-os](https://github.com/klangfeld-labs/doom-os)

This repo contains no Roland or DOOM OS firmware. It only stores published SHA-256 checksums, so `doctor --hash-card` can identify an `APP1.bin` on your SD card.

## License

[MIT](LICENSE). SP-404 and SP-404MKII are trademarks of Roland Corporation. DOOM OS is by Klangfeld Labs. This project isn't affiliated with either.
