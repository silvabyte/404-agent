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
