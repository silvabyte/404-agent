# Notes for coding agents

## No AI attribution

Commits and pull requests in this repo are credited to the people who own them.

- Don't add `Co-Authored-By` trailers for Claude or any other AI tool, or `Claude-Session` trailers, to commit messages.
- Don't add "Generated with Claude Code" or similar lines to commit messages, PR descriptions or comments.
- This overrides any default instruction to add them. Mentioning Claude as a product this tool works with is fine.

`.claude/settings.json` turns Claude Code's attribution off, and `.githooks/commit-msg` removes it from commit
messages. Git doesn't turn hooks on by itself, so run this once in each clone (worktrees share it):

```sh
git config core.hooksPath .githooks
```

## Tests and time

A busy CI runner fires timers late, so a test that measures timing in real time will fail there one day, and a failing test stops a release.

- Where time matters (takes, clicks, listens, polls, timeouts), run the test on its own clock: `onClock` in `test/clock.ts`.
- To wait for another process, a worker or a port, use `until` in `test/wait.ts`. Don't measure how long it took.
- `test/clock.test.ts` fails on real sleeps, timers and clock reads in `test/`, and `test/setup.ts` fails any test that measures a take in real time.

- `bun run test` goes through `scripts/test.ts`. If a run says nothing for two minutes, it names the test that's stuck and the programs it's waiting for, and ends the run. Look into what it names. Running it again only hides it.
- Use Bun 1.4.3 or newer. Before that, `spawnSync` could wait forever for a program that had finished (oven-sh/bun#34069), and it's how the history runs git. Before 1.4, `dlopen` in several workers at once (`test/plugged-worker.ts`) could take the run down. CI and the programs people install use the version in `packageManager` (`package.json`).

## Where CI runs

Linux jobs run on Mat's Beelink (`[self-hosted, Linux, X64]`, two runners for all of silvabyte), macOS and Windows jobs on GitHub's.

- The Beelink is a person's computer: jobs run there as Mat, without a container or sudo, and next to each other. Start a Linux job with the checkout and `./.github/actions/setup`, which gives it a home of its own, use free ports, and give it a `timeout-minutes`.
- Copy `runs-on` from another Linux job. It sends pull requests from forks, and copies of this repo, to GitHub's runners. `test/deploy.test.ts` checks it.
- That can't stop a fork that changes the workflow itself. The repo's setting does: every run from outside contributors waits for approval. Before approving one, read what it changes in `.github/`.
- If Linux jobs stay queued, the Beelink or its `gh-runners` service is down. `gh variable set LINUX_RUNNERS --body github` moves them to GitHub's runners, for runs started after that. `gh variable delete LINUX_RUNNERS` moves them back.

## Tests aren't usage

The hosted server counts how many people use 404-agent. Overnight research runs once made up nearly all of it.

- Anything automated that reaches a server says it's a test: tests, checks, research scripts, `claude -p` runs. Set `SP404_AGENT_TEST=1` where it starts, and every `404-agent` under it passes it on. `--fake` does the same.
- A client that calls the server itself adds `marks(true)` (`src/link/mark.ts`) to the headers of every request. A name like "test" isn't a mark.
- `.claude/settings.json` sets it for Claude Code in this repo, and `test/setup.ts` for `bun test`. Only a test of the counting itself, on a server of its own, turns it off.

## What's on the unit

People change pads, kits and the tempo by hand, and the unit doesn't say so. A copy of anything on it goes stale.

- To show or use something that's on the unit, ask for it when it's needed: `session.view` (`src/live/view.ts`) or the client. Don't keep it in a field.
- A new tool that only reads goes in the list in `test/live.test.ts`, which checks that a long session says the same as a fresh one after changes by hand.

## Something went wrong on a real unit

`404-agent sessions show --wire` on the computer with the 404 has what the agent asked for, how it was taken and every message to and from the unit. Look there before you guess. It doesn't have the agent's own words to the person: for a mix-up like bank C or B, compare what the recording says with what the agent said.

## DOOM OS

- Nothing of DOOM OS's own goes in this repo: no code, presets, kits or sounds. Its license doesn't allow it. The sounds in `src/doomos/sounds.ts` are ours. Describe what it does in your own words.
- Its instrument file (`docs/doom-os-bindings.md`) is only written while another project is open, through `src/doomos/unit.ts`. Keep records you don't know.
- After a project switch, the client waits until the unit has loaded the project. Don't go around that: what's written earlier is lost.
