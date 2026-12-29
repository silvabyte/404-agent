#!/bin/sh
# Install 404-agent, or update it.
#
#   curl -fsSL https://404agent.dev/install.sh | sh
#   curl -fsSL https://404agent.dev/install.sh | sh -s -- link CODE     then run: 404-agent link CODE
#
# It puts the latest release in ~/.local/share/404-agent and a 404-agent command in ~/.local/bin.
# It never uses sudo. If something is missing, it says what to install and stops.
set -eu

REPO="${SP404_AGENT_REPO:-https://github.com/silvabyte/404-agent.git}"
APP="${SP404_AGENT_APP:-$HOME/.local/share/404-agent}"
BIN="${SP404_AGENT_BIN:-$HOME/.local/bin}"

say() { printf '%s\n' "$*" >&2; }
die() { say "404-agent: $*"; exit 1; }

main() {
	[ "$(uname -s)" = Linux ] || die "the computer the 404 is plugged into needs to run Linux."
	missing=""
	for c in git bun; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
	if [ -n "$missing" ]; then
		die "install these first, then run this again:$missing
  Arch:   sudo pacman -S --needed git ffmpeg bun
  Others: git and ffmpeg from your package manager, bun from https://bun.sh"
	fi
	command -v ffmpeg >/dev/null 2>&1 || say "Note: install ffmpeg too, to load mp3 and flac."

	tag=$(git ls-remote --tags --refs --sort=-version:refname "$REPO" 'v*' | sed -n '1s|.*refs/tags/||p')
	[ -n "$tag" ] || die "can't reach $REPO"
	if [ ! -d "$APP/.git" ]; then
		[ ! -e "$APP" ] || die "$APP is in the way. Move it, then run this again."
		git init -q "$APP"
	fi
	git -C "$APP" fetch -q --depth 1 --no-tags "$REPO" "refs/tags/$tag" || die "can't download $tag from $REPO"
	git -C "$APP" -c advice.detachedHead=false checkout -q FETCH_HEAD || die "$APP has changes of yours. Move it away, then run this again."
	(cd "$APP" && bun install --production --frozen-lockfile >/dev/null 2>&1) || die "bun install failed. See why: cd $APP && bun install"

	mkdir -p "$BIN"
	if [ -e "$BIN/404-agent" ] && [ ! -L "$BIN/404-agent" ]; then die "$BIN/404-agent is in the way. Move it, then run this again."; fi
	ln -sf "$APP/src/cli.ts" "$BIN/404-agent"
	say "Installed 404-agent ${tag#v}."
	case ":$PATH:" in *":$BIN:"*) ;; *) say "Add $BIN to your PATH to run it by name." ;; esac

	if [ $# -gt 0 ]; then
		exec "$BIN/404-agent" "$@"
	fi
	if systemctl --user is-enabled -q 404-agent.service 2>/dev/null; then
		systemctl --user restart 404-agent.service
	else
		say "Next: plug in the 404, then run 404-agent doctor"
	fi
}

main "$@"
