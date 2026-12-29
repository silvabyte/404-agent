# Changelog

Each merge to main that changes the tool (anything outside `website/`, `.github/` and this file) is released
automatically: see `scripts/release.ts`. Write notes for the next release under "Unreleased"; if it's
left empty, the release lists the commits instead. Add a `Release: minor` (or `major`, or `skip`)
line to a commit message to choose the bump; the default is a patch.

## Unreleased

<!-- Notes for the next release go here. Leave empty to use the commit list. -->

### README
- Opens with what 404-agent is: an AI production assistant for the SP-404MKII. Ask for a sound, a chop, a pattern or an effect, and it happens on the unit; every change is saved, so you can undo anything.
- "What to ask" leads with production. The starter prompts are listed as produce, jam, teach, practice, coach.
- "Claude Desktop and other apps": `setup json` prints the settings to paste into your app's MCP config.

### Website
- The landing page is at https://404agent.dev, with the promo film.

### Releases
- Merges to main now cut a release like this one, with a CHANGELOG.md entry.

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

