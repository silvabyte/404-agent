# 404-agent

An AI production assistant for the **Roland SP-404MKII**. Ask for a sound, a chop, a pattern or an effect, and it happens on the unit.

Use Claude Code, Claude Desktop, OpenCode or another AI agent. Every change is saved, so you can undo anything.

Works with stock firmware 5.52 and with DOOM OS. Runs on macOS, Windows and Linux, with the 404 plugged in over USB-C.

Website: [404agent.dev](https://404agent.dev)

## Get started

**Have your agent do it.** Paste this to Claude Code or OpenCode on the computer your 404 is plugged into:

> Set up 404-agent from https://github.com/silvabyte/404-agent for my SP-404MKII. Follow its README.

When it's done, restart your agent. A session that's already open doesn't see the 404 until then. In Claude Code, `claude --continue` brings the conversation back.

**Or do it yourself:**

1. **Install it.**

   On **macOS** (13 or newer). You need `git` (`xcode-select --install`), and `ffmpeg` to load mp3 and flac (`brew install ffmpeg`).
   ```sh
   curl -fsSL https://404agent.dev/install.sh | sh
   ```
   On **Windows** (10 or newer), in PowerShell. You need `git` (`winget install Git.Git`), and `ffmpeg` to load mp3 and flac (`winget install Gyan.FFmpeg`).
   ```powershell
   irm https://404agent.dev/install.ps1 | iex
   ```
   On **Linux**. You need `git`, `bun` and `ffmpeg` (on Arch: `sudo pacman -S --needed git bun ffmpeg`).
   ```sh
   curl -fsSL https://404agent.dev/install.sh | sh
   ```
   **On a Mac, open a new terminal when it's done.** The one you installed from can't find `404-agent` yet.
2. **Plug the 404 straight into the computer** with USB-C. Don't use a hub. Then power it on.
3. **Check it:**
   ```sh
   404-agent doctor
   ```
   Look for a line like `unit: project 1, bank A, pad 1`. That's what's selected on your 404, so it's connected. If it's not there, see [Troubleshooting](#troubleshooting).

   On Linux, it asks for your password the first time, to let your user open the 404's USB port. You don't have to log out or restart. macOS and Windows don't need this.
4. **Connect your agent.** For Claude Code:
   ```sh
   404-agent setup claude
   ```
   With DOOM OS: `404-agent setup claude --firmware doomos`. For another agent, see [Connect more agents](#connect-more-agents).
5. **Start your agent and ask for something.** If it was already open, restart it first.

**Optional: let it feel how hard you hit.** Your agent hears your pad hits either way. With pad notes on, it also gets velocity and exact timing, which it needs to tell you if you're rushing. On the 404:

1. Hold `SHIFT` and press pad 13 to open UTILITY.
2. Turn `VALUE` to SYSTEM and press it.
3. Turn `CTRL 3` to the MIDI tab.
4. Set PAD Note Out to ON.

Your agent talks to `https://mcp.404agent.dev`, and the server passes each request to the computer your 404 is plugged into. Want it all on your own machine? See [Run it yourself](#run-it-yourself).

## Connect more agents

| Agent | How |
|---|---|
| Claude Code | `404-agent setup claude` |
| OpenCode | `404-agent setup opencode`, then paste what it prints |
| Claude Desktop, claude.ai, ChatGPT | `404-agent setup app`, then follow what it prints |
| Other apps | `404-agent setup json` for a config, or give the app `https://mcp.404agent.dev/mcp` |

Restart an agent that was already open. For Claude Code on another computer, `404-agent setup claude --print` gives you a line to run there.

**What `setup` prints has a private key in it**, for OpenCode, `json` and `--print`. Anyone with the key can use your 404 through the server, so keep it out of screenshots and videos. If it gets out, [disconnect that one](#your-account) and run `setup` again. `setup claude` doesn't show the key.

With DOOM OS, add `--firmware doomos` to the `setup` command, whichever agent it's for.

You can also start from the agent, on any computer:

```sh
claude mcp add --transport http -s user sp404 https://mcp.404agent.dev/mcp
```

Sign in with `/mcp` and press Connect. Ask for something, and it gives you the one command that links your 404.

All your agents share the same 404.

## More than one computer

Move the 404 between computers and your agents follow it. Set up each computer once:

1. On a computer that's already set up, get a code: `404-agent account code`
2. On the other one, install 404-agent and run `404-agent link CODE`

From then on, plug the 404 into either one. Agents on both reach it wherever it is, also the ones you left open. If the two computers had an account each, the code makes them one, and agents on both keep working.

- **Agents that start 404-agent themselves** (`404-agent mcp`) follow the 404 too once their computer is linked. Restart them after linking, or reconnect with `/mcp` in Claude Code. To keep one on its own computer's USB, set it up with `--local`.
- **The firmware setting goes along.** If the 404 runs DOOM OS and a linked computer knows that, `404-agent link CODE` sets it on the new one too. To change it: `404-agent config set firmware stock|doomos|auto`, then `404-agent link`.
- **Files and undo stay on the computer.** File paths are those of the computer the 404 is plugged into. Each computer can undo the changes made while the 404 was plugged into it. Your agent is told when the 404 has moved.

## Your account

There's no sign-up. Your account is made the first time you connect. It has no name, email or password.

```sh
404-agent account                 # your agents and computers
404-agent account code            # a code for another computer or app (works once, 15 minutes)
404-agent account remove ID       # disconnect one agent or computer
404-agent account delete          # delete the account
404-agent unlink                  # stop linking this computer
```

- **Each agent has its own key.** Remove one and the others keep working. `404-agent account` shows each one's ID, and when it was added and last used. The name works too, if only one has it.
- **Your computer's key never leaves it.** It signs every request, and each signature works once.
- **Your computer dials out.** No open ports.
- **Agents that come in through a server can't touch hidden files** (like `~/.ssh`, `~/Library` or `AppData`), and can't overwrite files on your computer.

What the server keeps: key fingerprints, the names of your agents and computers, and how often each tool is used. What you ask for and your sounds pass through and are never stored.

## Run it yourself

Pick one. Your agent can do any of these for you: paste it the line in quotes.

**On this computer, with no server.** Your agent starts 404-agent itself, and nothing leaves the computer.

> "Set up 404-agent from https://github.com/silvabyte/404-agent to run locally, with no server."

```sh
404-agent setup claude --local     # or: setup opencode --local, setup json --local
```

**Your own server, on any computer.** Agents on your other machines can use it too.

> "Run the 404-agent server from https://github.com/silvabyte/404-agent on this machine and connect my 404 to it."

```sh
404-agent serve                                      # add --host 0.0.0.0 to reach it from other machines
404-agent config set server http://127.0.0.1:4404    # on the computer with the 404
404-agent setup claude
```

On the internet, put it behind HTTPS (Caddy, a Cloudflare tunnel) and add `--url https://your.address`.

**Your own Cloudflare account.** The free plan is enough.

> "Deploy the 404-agent server from https://github.com/silvabyte/404-agent to my Cloudflare account and connect my 404 to it."

```sh
git clone https://github.com/silvabyte/404-agent.git && cd 404-agent && bun install
cd server && bun install && bunx wrangler deploy
404-agent config set server https://404-agent-mcp.YOU.workers.dev
404-agent setup claude
```

More in [server/README.md](server/README.md). To go back: `404-agent config set server https://mcp.404agent.dev`.

## What to ask

- "Make a dusty 808 kick on A5 and tune it down two semitones."
- "Chop the loop on B1 at the hits into 8 and put SX Reverb on bus 3."
- "Load every sample in ~/kits/dusty onto bank C."
- "Find some 909 kicks on my SD card and put the best one on A1."
- "Make me some 80s new wave beats, with whatever fits from my SD card and DOOM OS."
- "Put the FM synth on B1 and write a bassline for it in C minor."
- "Set the tempo to 92 and write a boom bap beat with what's on bank A."
- "Write a half-time variation of pattern A1 and play it."
- "That was worse. Undo it."
- "Watch me play and tell me if I'm rushing."
- "Drill me on pattern A1 and score each take."

Ready-made first messages: `produce`, `jam`, `teach`, `practice` and `coach`. In Claude Code type `/mcp__sp404__jam`; in OpenCode, `/sp404:jam`. Add a focus after it, e.g. `/sp404:teach ghost notes`.

## Undo

Every change is saved to a local git repo before and after, so you can undo it, even after a restart.

- Ask the agent to undo or redo, or run `404-agent undo [N]`, `404-agent redo [N]` or `404-agent changes`.
- The history lives in `~/.404-agent/history`.
- Changes you make on the unit by hand are saved the next time 404-agent touches that state.
- Effects: undo restores the settings the agent made. The unit can't report its own effect settings.

## What happened? Sessions

404-agent records what your agents do with the 404, so you can find out later why something went wrong: what the agent asked for, what 404-agent made of it, which files and pads it wrote, what the 404 answered, and what the agent was told. It's on from the start, and works the same through a server or without one.

```sh
404-agent sessions                       # list them
404-agent sessions show                  # the last one, step by step
404-agent sessions show 2026-12-30       # another one, by name
404-agent sessions show --wire           # with every message to and from the 404
404-agent config set sessions off        # stop recording (on: start again)
```

Or let your agent look: "Run `404-agent sessions show` and find out why that pattern ended up in bank B."

- A session starts with the first thing an agent asks, and ends after half an hour without anything.
- They're on the computer the 404 is plugged into, in `~/.404-agent/sessions`, as JSON lines. They're never sent anywhere, and agents that come in through a server can't read the files. To delete them, delete the folder.
- The oldest are deleted once there's more than 200 MB.
- 404-agent can't see your chat, so what you and the agent said to each other isn't in there.

## Safety

404-agent never writes or deletes firmware or bootloader files (`SP404MKII_APP*`, `QSPI.bin`, factory images and similar).

## DOOM OS

Connect your agent with `404-agent setup claude --firmware doomos` (or `setup opencode`, `setup app`). Already connected? Run it again with that added. Pad hits, playback, reading and snapshots work the same as on stock, and snapshots keep DOOM OS's own project data. The first time it writes a pattern, the agent asks you to check that DOOM OS shows it right, and remembers your answer. If something looks wrong, undo.

The agent loads DOOM OS's instruments onto pads for you: FM, wave, poly, bass, mallets, and the 808 and 909 drums, one at a time or as a kit. It can change their settings and write basslines and melodies for them, and you can edit them in DOOM OS as usual. The kits that come with DOOM OS you load on the unit once; the agent can then copy them to other projects. [How it works](docs/doom-os-bindings.md)

## Troubleshooting

| Problem | Fix |
|---|---|
| `404-agent`: command not found | Open a new terminal. On Linux, if that doesn't help, add `~/.local/bin` to your PATH. |
| Your agent doesn't see the 404 | Restart the agent. Still nothing? Run `404-agent setup claude` again (or `setup opencode`). |
| `doctor` finds no serial port | Plug in without a hub and power the unit on. |
| You unplugged the 404 or turned it off | Plug it back in and turn it on. 404-agent reconnects within a few seconds. If a change was cut short, undo takes it back. |
| "Another program has the port open" | Close it. Roland's SP-404MKII app and 404-agent can't both use the 404. |
| Permission denied on `/dev/ttyACM*` or `/dev/snd/midi*` | `404-agent access`. To see what it runs as root: `404-agent access --print`. |
| The port keeps disappearing | ModemManager is probing it. `404-agent access` tells it not to. |
| No MIDI port | Linux: `amidi -l` lists the SP-404MKII if it's there. macOS: Audio MIDI Setup, Window > Show MIDI Studio. Windows: Device Manager. |
| macOS: the agent can't hear the 404 | macOS asks once whether 404-agent may use the microphone, because the 404 is a sound input. To change it: System Settings > Privacy & Security > Microphone. An update can make it ask again. |
| Windows: the agent can't hear the 404 | Turn on Settings > Privacy & security > Microphone > Let desktop apps access your microphone. |
| MIDI port `EBUSY` | Close the other program using it (a DAW in raw MIDI mode, `amidi --dump`, `a2jmidid`). |
| No velocity on pad hits | Turn on PAD Note Out: hold `SHIFT` and press pad 13, then SYSTEM, the MIDI tab. See the end of [Get started](#get-started). |
| Your 404 uses MIDI Mode B | Add `--midi-mode B`. |
| Loading mp3/flac fails | Install `ffmpeg`: `sudo pacman -S ffmpeg`, `brew install ffmpeg` or `winget install Gyan.FFmpeg`. Then run `404-agent link` again from a new terminal. |
| Your agent says no linked computer has the 404 | Plug it into a linked one, or [link the computer it's in](#more-than-one-computer). |
| Your agent says the computer is offline | Turn it on, then run `404-agent link` on it. |
| Something still doesn't work | See what the link is doing. Linux: `journalctl --user -u 404-agent -n 50`. macOS: `~/Library/Logs/404-agent.log`. Windows: `~\.404-agent\link.log`. |

## Command line

To update, run the install command again.

The background link is a systemd user service on Linux, a launchd agent on macOS and a startup app on Windows. It starts when you log in, and `404-agent unlink` takes it out. To remove 404-agent after that, delete `~/.local/share/404-agent` and `~/.local/bin/404-agent`, or on Windows `%LOCALAPPDATA%\Programs\404-agent`.

```sh
404-agent doctor              # find the unit and check access
404-agent access              # Linux: let your user open the unit (doctor and setup do this too)
404-agent setup opencode      # connect an agent (claude, opencode, app, json)
404-agent link                # link this computer's 404 again
404-agent account             # your agents and computers
404-agent watch               # print pad hits as you play
404-agent status              # current project, bank and pad
404-agent changes             # list changes you can undo
404-agent undo [N]            # undo the last N changes
404-agent redo [N]            # redo them
404-agent sessions show       # what agents did, step by step
404-agent snapshot            # back up the current project to ~/.404-agent/projects
404-agent show --pattern A1   # print a pattern as a step grid
404-agent ls                  # browse the unit's files (SD: for the card)
404-agent config set firmware doomos   # save a setting
```

Files go to `~/.404-agent/` (set `SP404_AGENT_HOME` to change it).

## Scripts

Every tool your agent gets also runs from the shell, with the same undo:

```sh
404-agent tools                                  # list them
404-agent tools chop_pad                         # what one takes
404-agent call set_effect '{"target":"bus1","effect":"Lo-fi","on":true}'
404-agent call load_kit '{"folder":"/home/me/kits/dusty","startPad":"C1"}'
404-agent call find_files '{"query":"909 kick"}'                       # on the unit's SD card
404-agent call find_sounds '{"query":"80s new wave beats"}'            # by style: DOOM OS, SD card and pads
404-agent call write_pattern '{"slot":"A1","grid":"A1 |x... x... x... x...| x4\nA2 |.... x... .... x...| x4"}'
echo '{"seconds":8}' | 404-agent call analyze_playing -
```

`call` prints the result and exits 1 if the tool failed. Add `--json` for the raw MCP result. `call play_pattern` plays to the end; Ctrl-C stops it.

## Development

```sh
git clone https://github.com/silvabyte/404-agent.git && cd 404-agent && bun install
bun run check                            # typecheck and tests
bun src/cli.ts doctor                    # run it from the source
bun scripts/build.ts --usb               # macOS and Windows: build the USB helper first (needs clang, or MinGW's gcc)
bun scripts/build.ts                     # build it as a program of its own, into build/
bun scripts/catalogue.ts                 # after changing a tool: update the server's tool list
```

```
src/errors.ts   everything that can go wrong, as typed errors
src/mcp/        MCP tools (one file per group in tools/), the sp404://guide pages, starter prompts, in-process client for `call`
src/catalog/    what the sounds are: drum machines, DOOM OS instruments and kits, words for styles, and one search over all of them (find_sounds)
src/server/     the hosted server: accounts, sign-in, relay, usage. Runs on Cloudflare or with `404-agent serve`
src/link/       this computer's side: its account, the link to the server, the background service, agents that follow the 404
src/live/       the live session: serial + MIDI link, events, playback, and what's on the unit (view.ts: ask it, don't keep a copy)
src/analysis/   timing, swing and dynamics; practice drills; sample transients and tempo
src/protocol/   the unit's serial protocol
native/         the USB helper for macOS and Windows: serial, MIDI and sound over pipes (see usb.h), and the background link on Windows
src/device/     unit client, serial transport, the USB helper's other end (usb.ts), access to the port (udev), firmware write guard, fake unit for the tests
src/doomos/     DOOM OS instruments: settings, our own sounds and kits, and putting them on pads
src/history/    git-backed undo and redo
src/sessions/   session recordings: what was asked, what went to the unit, and what came back
src/audio/      WAV/SMP conversion, ffmpeg, built-in synth
src/formats/    patterns, pads, project settings and other file formats
src/midi/       MIDI I/O and pad-to-note maps
src/projects/   project snapshots
scripts/        release.ts: the next version and its notes; build.ts: programs for each system
server/         Cloudflare config for mcp.404agent.dev (see server/README.md)
website/        the site at 404agent.dev (see website/README.md)
```

Anything that waits, does I/O or can fail is an [Effect](https://effect.website). What opens the unit, a port or a server
lives in a scope, which closes it. File formats, the unit's protocol and the analysis are plain functions.

### Releases

Every push to main that changes the tool is released by CI: version bump, a `CHANGELOG.md` entry, a tag and a GitHub release. Write the notes under "Unreleased" in `CHANGELOG.md`, or leave it empty to list the commits. A patch bump is the default; put `Release: minor` (or `major`, or `skip`) on its own line in a commit message to change that. `bun scripts/release.ts` previews the next release. CI builds the programs for each system, tries them out and adds them to the release before it's published. Each release also deploys the server. Changes to `website/` deploy the site instead.

## Sources

- Serial protocol and file formats: [SparkyMK2](https://github.com/TuscanPL/SparkyMK2) `docs/re/`. Written independently from those notes; no code was copied.
- MIDI chart and effect CCs: [404Lab](https://github.com/jjjadeRRR/404Lab) `knowledge/notes/midi.md`
- Effect numbers: Roland SP-404MKII Reference Manual 5.50, pp. 157-160. CTRL 1-3 names: [DM-404](https://github.com/nickpetty/dm-404) `core/fx/fxparams.h`
- DOOM OS: [klangfeld-labs/doom-os](https://github.com/klangfeld-labs/doom-os)

This repo contains no Roland or DOOM OS firmware. It only stores published SHA-256 checksums, so `doctor --hash-card` can identify an `APP1.bin` on your SD card.

## License

[MIT](LICENSE). SP-404 and SP-404MKII are trademarks of Roland Corporation. DOOM OS is by Klangfeld Labs. This project isn't affiliated with either.
