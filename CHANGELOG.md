# Changelog

Each merge to main that changes the tool (anything outside `website/`, `.github/` and this file) is released
automatically: see `scripts/release.ts`. Write notes for the next release under "Unreleased"; if it's
left empty, the release lists the commits instead. Add a `Release: minor` (or `major`, or `skip`)
line to a commit message to choose the bump; the default is a patch.

## Unreleased

<!-- Notes for the next release go here. Leave empty to use the commit list. -->

- **After `404-agent setup`, every agent on that computer follows the 404**, also the ones that start `404-agent mcp` themselves. Before, only `404-agent link` did that, and the others stayed on that computer's own USB. To keep one there, set it up with `--local`.
- **You say once that your 404 runs DOOM OS.** `--firmware` and `--midi-mode` given to `setup` or `link` are saved as settings. Before, running `404-agent link` again lost them, and `config set firmware` didn't change a link that was set up with `--firmware`.
- `404-agent link CODE` takes over the firmware setting from the account's computer that's linked, so a 404 with DOOM OS is treated as one on the next computer too.
- A link that was given a `--port` looks at that port to tell whether the 404 is plugged in.

## 0.7.9 (2026-12-31)

- **Sessions are recorded**, so you can find out later why something went wrong: what your agent asked for, what 404-agent made of it, what went to the 404 and what came back. `404-agent sessions` lists them, and `404-agent sessions show` goes through the last one. They stay on your computer. To turn it off: `404-agent config set sessions off`.
- When a pattern's slot is in another bank than its sounds, `write_pattern` says so. An agent had put sounds on bank C and patterns in bank B, and said it was all on bank C.
- 404-agent could freeze while saving a change, because of a bug in Bun, which it's built with. It's built with a newer Bun now. If you run it with your own Bun (on Linux), update that to 1.4.3 or newer.

<details><summary>Commits</summary>

### Changes
- Record sessions, and say which bank a pattern and its sounds are in (#26) ([fe7e87f](https://github.com/silvabyte/404-agent/commit/fe7e87f4f89e9e9b2509150358c74e2b6247f66c))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.8...v0.7.9

## 0.7.8 (2026-12-31)

### Changes
- Setup finds an npm Claude Code on Windows when its path has a space (#28) ([e83f061](https://github.com/silvabyte/404-agent/commit/e83f061cfaca3213b5228f86334b6a67dbfd6644))

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.7...v0.7.8

## 0.7.7 (2026-12-31)

- **`404-agent setup claude` connects Claude Code by itself.** There's no second command to copy, and your private key isn't shown. Run it again to replace the connection. `--print` prints the line instead, for another computer.
- On Linux, `404-agent doctor` lets your user open the 404 if they can't yet. You don't have to run `404-agent access` first.
- **`404-agent account remove` disconnects one agent.** It used to take out every one with that name, and every Claude Code has the same name. `404-agent account` now shows an ID for each. If a name fits several, it lists them and removes nothing.
- `setup` warns you when what it prints has a private key in it.
- The README and the website say what to do after installing: open a new terminal on a Mac, and restart an agent that was open. PAD Note Out is optional, and the README says which buttons to press.

- Safer: a firmware file's name with a dot or space at the end is refused too, because the card stores it without. Agents that come in through a server can't read or change 404-agent's own key and settings, wherever `SP404_AGENT_HOME` puts them.
- Undo: a change that changed nothing isn't an undo step. Changes made by hand to files with accents in their names are noticed.
- Pads: a start at or after the end is refused. Accents in names become plain letters the unit can show ("Café" is "Cafe").
- Sound: surround files, like a film's, keep their centre channel. Levels are right for sounds on one side or out of phase.
- Search: `find_sounds` opens likely folders on a slow card and doesn't read a machine's name as a sound. `find_files` finds names with brackets in them.
- Connection: a call ends when its computer connects again, not ten minutes later. `events` works after a restart. `sudo 404-agent access` gives access to the person who ran it.

<details><summary>Commits</summary>

### Changes
- Fixes from a review of 0.7: file safety, honest undo, sound levels and search (#25) ([e2050a5](https://github.com/silvabyte/404-agent/commit/e2050a568e03f33e301350a986c4c3d7d1be68bb))
- Setup connects Claude Code by itself, and the quick start says every step (#27) ([b6ae4b1](https://github.com/silvabyte/404-agent/commit/b6ae4b13efe0d92967d8156067b7af3664ea6423))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.6...v0.7.7

## 0.7.6 (2026-12-31)

- **404-agent runs on macOS and Windows.** Everything that worked on Linux does there too: serial, MIDI, hearing the unit, and the background link. It's a program of its own, so you only need git.
  - macOS: `curl -fsSL https://404agent.dev/install.sh | sh`
  - Windows, in PowerShell: `irm https://404agent.dev/install.ps1 | iex`
- Releases come with programs for Linux, macOS and Windows.
- `404-agent restart` starts the background link again.

<details><summary>Commits</summary>

### Changes
- Run on macOS and Windows (#24) ([55af59e](https://github.com/silvabyte/404-agent/commit/55af59e003a314956a9398edc6a963135724ccd2))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.5...v0.7.6

## 0.7.5 (2026-12-30)

- Tests and automated runs aren't counted in the server's usage any more. Set `SP404_AGENT_TEST=1` for a script, or send the header `x-404-agent-test: 1`. `--fake` does it too.
- `404-agent stats export` prints every row of the usage, and `404-agent stats forget app NAME` (or `account ID`) deletes what shouldn't have been counted.

<details><summary>Commits</summary>

### Server
- Tests and automated runs aren't counted as usage ([351c4b1](https://github.com/silvabyte/404-agent/commit/351c4b1f07098c7d5262c5981095d634b794c2a8))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.4...v0.7.5

## 0.7.4 (2026-12-30)

- Fixed: `undo` could say that pads were changed on the unit, or that it didn't take effect, when all was well. The unit fills in a tempo of its own when a project is opened again.
- The guide says that `find_sounds` searches DOOM OS, the SD card and the pads already loaded.

<details><summary>Commits</summary>

### Changes
- Undo doesn't take the unit's own tempo for a change, and the guide says where find_sounds looks ([db0de84](https://github.com/silvabyte/404-agent/commit/db0de844d97a20cf1df2041f18ba3534934c78e3))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.3...v0.7.4

## 0.7.3 (2026-12-30)

- `find_sounds` says sooner that it found nothing: about 5 seconds, not 15. Folders with only one of the words in their name no longer keep it looking.
- `warm pad` and `wave pad` were far quieter than the other sounds, and `syn drum` and `808 conga` a bit. They're now about as loud.
- Fixed: pads that were deleted still showed up in `project` and `find_sounds` once another project was open. The unit doesn't save that a pad was deleted.
- Fixed: undoing a big kit said that it "didn't take effect", because the unit was still deleting pads.

<details><summary>Commits</summary>

### Changes
- find_sounds gives up after 4 seconds without a find ([1a02402](https://github.com/silvabyte/404-agent/commit/1a02402a4f13d3a368a7a63be07f7030ad9ccc9e))
- Deleted pads are gone everywhere, and four quiet sounds are louder ([c19fdd7](https://github.com/silvabyte/404-agent/commit/c19fdd714f7803cbed578029439284f7f7d8ede1))
- Test the wait for a delete with plain samples ([7fdf281](https://github.com/silvabyte/404-agent/commit/7fdf281b7133736659557d5029e18a78eaa316d7))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.2...v0.7.3

## 0.7.2 (2026-12-30)

- Loading a whole kit into another project no longer switches projects twice per pad, so it takes seconds and not over a minute.
- `find_sounds` understands more styles, and a word it doesn't know no longer empties the answer. It says which words those were. "FM bass" finds the FM synth.
- Fixed: `project`, `set_project` and `undo` failed for a project that wasn't open on the unit.
- Fixed: on DOOM OS, `preview_pad` played the pad selected before.
- Fixed: with several computers linked, the offline message could name one that never had the 404.

<details><summary>Commits</summary>

### Changes
- Fix what a night on a real unit turned up ([3fa1b2d](https://github.com/silvabyte/404-agent/commit/3fa1b2d00d41881a0e1afb3e3009cdc6778ae92e))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.1...v0.7.2

## 0.7.1 (2026-12-30)

- Playing along takes far fewer calls. While your agent followed you play, it made one call per note, and each call sends the whole conversation again. Now it makes one per phrase: `events` with `waitMs` waits until you pause for 2 seconds. `pauseMs` changes that, and 0 returns at the first event as before. Sessions that only write beats or load sounds make as many calls as they did.
- Shorter answers from the tools, with the same facts. Patterns come as grids that also show velocities and held notes; ask for `notes` to get every note too. `events` lists hits compactly, one line for a knob's turn. `project`, `list_files`, `changes`, `history` and others are shorter as well, and `project` can show one bank.
- `write_pattern` takes the `.BIN` from `capture_playing` as `file`, so a take goes onto the 404 exactly as played.
- The guide is split into pages (practice, MIDI, DOOM OS), read when they're needed. On DOOM OS, `status` tells agents which page to read.
- If you parse what `404-agent call` prints: the answers of `project`, `read_pattern`, `capture_playing`, `list_files`, `find_files`, `load_kit`, `events`, `set_project`, `analyze_sample`, `analyze_playing`, `compare_playing`, `changes`, `history` and `status` have a new shape.
- Fixed: `undo` and `redo` answered with the whole change history. `events` could skip a hit that came in while it was answering.

<details><summary>Commits</summary>

### Changes
- Answer agents in fewer calls and fewer tokens ([762ece3](https://github.com/silvabyte/404-agent/commit/762ece3471d895635b4f4d6838509823693bd3d2))
- Let agents choose how long events waits, and show synth and settings in full ([55a962f](https://github.com/silvabyte/404-agent/commit/55a962f364cefa468b6d5da3f8b2e497d3d269c3))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.7.0...v0.7.1

## 0.7.0 (2026-12-30)

- DOOM OS instruments load from chat: "put the FM synth on B1". All 20 of them, by name, with any settings changed, or as whole kits. They play live and can be edited in DOOM OS. `copyFrom` copies a bank from another project, instruments and all.
- `find_sounds` picks sounds for a style, machine or part ("80s new wave", "909 kick") across DOOM OS, the SD card and your pads.
- Patterns can have pitches, so the agent can write basslines, melodies and chords.
- `hear_unit` records the 404 over USB and measures level and notes.
- Fixed: a sample loaded into another project could be lost without an error, if that project was still opening.

<details><summary>Commits</summary>

### Docs
- The layout of DOOM OS's BINDINGS.DAT ([de1caed](https://github.com/silvabyte/404-agent/commit/de1caed60f599e50fdce8329b523d972655d121e))
- Loading DOOM OS instruments by file works on a unit ([87d3935](https://github.com/silvabyte/404-agent/commit/87d39353c306060d2b60f5976f8899421c1c5e63))

### Changes
- Find sounds by style across DOOM OS, the SD card and pads ([4e433f3](https://github.com/silvabyte/404-agent/commit/4e433f36a16b27fe47320caf37734e2f56a0d7d9))
- Load DOOM OS instruments by name, and write melodies ([2916f64](https://github.com/silvabyte/404-agent/commit/2916f64f63a78baed35dfddffac69db34b57df08))
- Notes for coding agents on DOOM OS ([63098a7](https://github.com/silvabyte/404-agent/commit/63098a7759f369d89f1a972389373830cb004505))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.6.0...v0.7.0

## 0.6.0 (2026-12-30)

### Changes
- Always show what's on the unit, and make beats quicker to write ([7298937](https://github.com/silvabyte/404-agent/commit/7298937e44e7bf0d020434c1404a977831bec066))

### Docs
- Live state, grids, the SD card and DOOM OS kits ([0260e7c](https://github.com/silvabyte/404-agent/commit/0260e7c83724b79778dc93992082aabbf1ca9f5c))

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.5...v0.6.0

## 0.5.5 (2026-12-30)

- Move the 404 between computers and your agents follow it. Link each computer once: `404-agent account code` on one, `404-agent link CODE` on the other.
- Agents that start `404-agent mcp` themselves follow it too, once you run `404-agent link` on their computer. With `--local` they stay on that computer's own USB, and `setup --local` now adds that.
- Setup needs no logout or restart any more. `404-agent access` lets your user open the 404 at once, also over SSH. It asks for your password once, and setup runs it for you. It also keeps ModemManager off the port.
- The background link waits for the network after a restart instead of failing first, and links again sooner after the computer wakes up.
- A computer that was taken off its account no longer makes itself a new one at the next login.
- Pad names, tempo and pattern grids always show what's on the 404 now, also after you change a pad, a kit or the tempo by hand. Before, they could show old names and an old tempo.
- Your agent notices what you change on the 404, like a kit you loaded, so you don't have to tell it.
- Beats are quicker to write: agents write patterns as step grids, the same ones they print, with repeats. They can also change part of a pattern and leave the rest exactly as it was.
- Agents offer to play a pattern after writing it.
- Set the tempo you hear in one step, also in projects with a tempo for each bank.
- Load samples and kits from the 404's SD card, and search it by name with `find_files`. `list_files` can go past 300 entries.
- DOOM OS: agents know how to load its drum kits and what's on their pads. They ask once whether written patterns show up right, and remember your answer.
- `doctor` no longer ends with `EBADF: bad file descriptor, close` (fixed in 0.5.4, and tested from now on). It also uses the port set with `--port`.

<details><summary>Commits</summary>

### Tests
- A closed port is closed once ([876c71d](https://github.com/silvabyte/404-agent/commit/876c71db197342de3c9998c1eb7b90b8fbd46748))

### Link
- Agents follow the 404 between computers, and setup needs no logout ([d303cf9](https://github.com/silvabyte/404-agent/commit/d303cf9fae3aa43f7b23bd2deeeebfa45b4533fd))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.4...v0.5.5

## 0.5.4 (2026-12-30)

- The tool and the server are rewritten with Effect. Tools, commands and addresses work as before.
- Unplug the 404 or turn it off at any point, even while 404-agent is connecting: it reconnects on its own a few seconds after the 404 is back. Before, it needed a restart.
- If the 404 goes away during a request, the agent hears so at once instead of waiting for a timeout.
- A snapshot that's cut short leaves the last one as it was.
- Ctrl-C during a change to the 404 finishes the change first, so undo always has the whole of it. A second Ctrl-C stops at once.
- If the cable comes out in the middle of a change, undo takes back that change. Before, it skipped to the one before it.
- When 404-agent lets go of the 404, it lets go completely. Before, it could keep MIDI busy and swallow the next program's first reply.
- `analyze_playing` names the right pad when one is out of time with the rest. Before, busy hats that rushed could put the blame on the kick or snare.

<details><summary>Commits</summary>

### Tool
- Rewrite the MCP tools, server, link and CLI with Effect ([b080545](https://github.com/silvabyte/404-agent/commit/b080545b328137acb504cd7e0ea302354a31c52d))

### Fix
- Undo after an unplug, and letting go of the 404 completely ([b5090dc](https://github.com/silvabyte/404-agent/commit/b5090dc414437df4ace2515ebdd621ce203f40a6))
- Unplugging or turning off the 404 at any point, and reconnecting ([f574f1f](https://github.com/silvabyte/404-agent/commit/f574f1fe6a39301fcf279dd31081a3e10560fa1a))
- Name the pad that's really out of time ([df8f369](https://github.com/silvabyte/404-agent/commit/df8f369c60203dad823b957c6e6bb6ea72c12f0b))

### Repo
- Keep AI attribution out of commits and pull requests ([8566b0d](https://github.com/silvabyte/404-agent/commit/8566b0d88114b4d4578d8bf8d48a9586ca2deedf))

### Tests
- Give each simulated 404 its own terminal ([b080356](https://github.com/silvabyte/404-agent/commit/b0803565ed0e1fbf2546ee282662bbe63e0e4a55))
- Measure time on a clock of their own, never the real one ([1663b65](https://github.com/silvabyte/404-agent/commit/1663b65db306374b64f6e59b339e5ba2d75955f8))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.3...v0.5.4

## 0.5.3 (2026-12-29)

### Server
- A private dashboard that says if anyone is using it ([82053f4](https://github.com/silvabyte/404-agent/commit/82053f4762bc4afb075187b5cef82d06c668170c))
- Check the dashboard's sign-in for real ([e3955d1](https://github.com/silvabyte/404-agent/commit/e3955d1fe14730e7df392b8aefec425cf06aa3fc))

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.2...v0.5.3

## 0.5.2 (2026-12-29)

- A new computer signs up correctly even if the hosted server is updated at that moment.

<details><summary>Commits</summary>

### Server
- A sign-up survives a lost reply during a deploy ([f4d4a48](https://github.com/silvabyte/404-agent/commit/f4d4a48c70c84ad3c13d3d5f5718ddac6a19eea7))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.1...v0.5.2

## 0.5.1 (2026-12-29)

- Connecting while the hosted server is being updated works the first time.

<details><summary>Commits</summary>

### Server
- Ask again when a call lands during a deploy ([3f0ae2f](https://github.com/silvabyte/404-agent/commit/3f0ae2f0121d8c441e54164f2eb1a3df6da0f0ee))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.5.0...v0.5.1

## 0.5.0 (2026-12-29)

### Hosted server
- **Connect an agent from anywhere.** `404-agent setup claude` now uses the server at https://mcp.404agent.dev. It passes each request to the computer your 404 is plugged into.
- **No sign-up.** Your account is made the first time you connect. Each agent gets its own key: see them with `404-agent account`, remove one with `404-agent account remove NAME`.
- **Claude Desktop, claude.ai and ChatGPT** connect with just the address: `404-agent setup app`.
- **`404-agent link`** keeps this computer linked in the background. It lets go of the 404 when another command needs it.

### Run it yourself
- `404-agent setup claude --local` keeps everything on your computer, as before. Agents you already connected keep working.
- `404-agent serve` runs the same server on any computer. `server/` deploys it to your own Cloudflare account.

### Install
- One command: `curl -fsSL https://404agent.dev/install.sh | sh`. Run it again to update.

<details><summary>Commits</summary>

### Server
- Hosted MCP server with automatic accounts, a link to the 404's computer, and usage stats ([0146f56](https://github.com/silvabyte/404-agent/commit/0146f5614db80dfaaf2b063689e997a28bdb36a5))
- Close the ways an agent's key could reach past the 404 ([471432f](https://github.com/silvabyte/404-agent/commit/471432f3dd0854c41c1c8bab688fb730e7e98b00))

### Changes
- Hosted server by default, install script, self-host docs, one app name in the stats ([8add6e8](https://github.com/silvabyte/404-agent/commit/8add6e8ec2abe99f48876128a3d9a8e366293dca))

### Listening
- No extra progress message when a timer fires early ([b0d0f83](https://github.com/silvabyte/404-agent/commit/b0d0f8385ecdce2ee305bfde50df521b50811be8))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.4.2...v0.5.0

## 0.4.2 (2026-12-29)

### Setup
- The README goes straight to setting up your 404. The "try it without a 404" path is gone from the README and `404-agent help`.

<details><summary>Commits</summary>

### Setup
- Go straight to a real 404, drop the simulator path ([a83bffa](https://github.com/silvabyte/404-agent/commit/a83bffab4289de27488527dbda74f651f34a45cf))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.4.1...v0.4.2

## 0.4.1 (2026-12-29)

### README
- Opens with what 404-agent is: an AI production assistant for the SP-404MKII. Ask for a sound, a chop, a pattern or an effect, and it happens on the unit; every change is saved, so you can undo anything.
- "What to ask" leads with production. The starter prompts are listed as produce, jam, teach, practice, coach.
- "Claude Desktop and other apps": `setup json` prints the settings to paste into your app's MCP config.

### Website
- The landing page is at https://404agent.dev, with the promo film.

### Releases
- Merges to main now cut a release like this one, with a CHANGELOG.md entry.

<details><summary>Commits</summary>

### README
- Production-assistant opening; drop "not yet tested on a real unit" ([9397084](https://github.com/silvabyte/404-agent/commit/9397084535f9b89206ec5fcc93438d4af81d60c8))

### CI
- Releases with a changelog on main, site deploys to Cloudflare, checks on branches ([b670222](https://github.com/silvabyte/404-agent/commit/b6702223ae6f64e3676bf089d3ddeb54463ba7b8))

### Site and README
- Drop the firmware section, tighten the copy ([8549c70](https://github.com/silvabyte/404-agent/commit/8549c70378bf16048d55de8a330cf705b578786b))

</details>

**Full diff:** https://github.com/silvabyte/404-agent/compare/v0.4.0...v0.4.1

## 0.4.0 (2026-12-29)

### New tools and features
- **Effects by name**, **sample analysis and chopping** (`analyze_sample`, `chop_pad`, `export_sample`), and **kits**.
- **Scripting CLI**: `404-agent call <tool>` runs any MCP tool from the shell (`--json` supported). `call play_pattern` plays to the end; Ctrl-C stops it.
- **Prompts** that read well in any client, including a `/practice` prompt.

### Play-along drills
- `play_pattern` options: `clickPad`, `countIn`, `click`, `muted`. `notes: []` with `click: true` gives a plain click.
- `compare_playing`, `analyze_playing` and `capture_playing` time a take against the click or the demo (`meanOffsetMs`, `offBySteps`). Click takes are cut to the click, and listening that starts mid-take still hears the whole take.
- Timing with no reference says so instead of reporting a near-zero offset.

### Long waits
- Long listens send MCP progress notifications and stop on cancel. `404-agent call` shows a countdown.

### Simulator
- An MCP server and `404-agent call` running side by side share one simulated unit, which never reloads mid-change.

### Speed (untested on hardware)
- The MCP server keeps the last 4 pads' audio, so repeat sample calls skip the slow serial read.

### Fixes
- Two `play_pattern` calls at once could leave a playback you couldn't stop.
- Playback lasts its full length, including trailing rests.

### Safety
- Firmware and bootloader files are still never written, deleted or renamed.

### Not yet tested
- Nothing in this release has run on a real unit. Tested with the simulator only (115 tests).

