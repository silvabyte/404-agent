#!/bin/sh
# Install 404-agent, or update it.
#
#   curl -fsSL https://404agent.dev/install.sh | sh
#   curl -fsSL https://404agent.dev/install.sh | sh -s -- link CODE     then run: 404-agent link CODE
#
# On Linux it puts the latest release in ~/.local/share/404-agent and a 404-agent command in ~/.local/bin.
# On macOS too, as a program that needs nothing else but git, and it adds ~/.local/bin to your PATH.
# It never uses sudo. If something is missing, it says what to install and stops.
# For Windows there's https://404agent.dev/install.ps1
set -eu

REPO="${SP404_AGENT_REPO:-https://github.com/silvabyte/404-agent.git}"
APP="${SP404_AGENT_APP:-$HOME/.local/share/404-agent}"
BIN="${SP404_AGENT_BIN:-$HOME/.local/bin}"
DOWNLOAD="${SP404_AGENT_DOWNLOAD:-https://github.com/silvabyte/404-agent/releases/latest/download}"

say() { printf '%s\n' "$*" >&2; }
die() { say "404-agent: $*"; exit 1; }

main() {
	case "$(uname -s)" in
	Linux) linux ;;
	Darwin) macos ;;
	MINGW* | MSYS* | CYGWIN*) die "on Windows, run this in PowerShell instead:  irm https://404agent.dev/install.ps1 | iex" ;;
	*) die "404-agent runs on Linux, macOS and Windows." ;;
	esac
	if [ $# -gt 0 ]; then
		exec "$BIN/404-agent" "$@"
	fi
	restart || say "Next: plug in the 404, then run 404-agent doctor"
}

# Start the background link again if there is one, so it runs the new version.
restart() {
	if [ "$(uname -s)" = Darwin ]; then
		[ -e "$HOME/Library/LaunchAgents/dev.404agent.link.plist" ] || return 1
		"$BIN/404-agent" restart >&2
	else
		systemctl --user is-enabled -q 404-agent.service 2>/dev/null || return 1
		systemctl --user restart 404-agent.service
	fi
}

macos() {
	# Without Apple's command line tools, /usr/bin/git is there but only asks to install them.
	if [ "$(command -v git)" = /usr/bin/git ] && ! xcode-select -p >/dev/null 2>&1; then
		die "install git first, then run this again:  xcode-select --install"
	fi
	command -v git >/dev/null 2>&1 || die "install git first, then run this again:  xcode-select --install"
	command -v ffmpeg >/dev/null 2>&1 || say "Note: install ffmpeg too, to load mp3 and flac:  brew install ffmpeg"

	# Under Rosetta uname says x86_64 on an Apple chip.
	cpu=x64
	if [ "$(uname -m)" = arm64 ] || [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then cpu=arm64; fi
	pack="404-agent-darwin-$cpu.tar.gz"
	if [ -e "$APP" ] && [ ! -e "$APP/404-agent-usb" ]; then die "$APP is in the way. Move it, then run this again."; fi
	if [ -e "$BIN/404-agent" ] && [ ! -L "$BIN/404-agent" ]; then die "$BIN/404-agent is in the way. Move it, then run this again."; fi

	mkdir -p "$(dirname "$APP")" "$BIN"
	new=$(mktemp -d "$APP.new.XXXXXX")
	trap 'rm -rf "$new"' EXIT
	say "Downloading 404-agent..."
	for f in "$pack.sha256" "$pack"; do
		curl -fsSL --retry 3 -o "$new/$f" "$DOWNLOAD/$f" || die "can't download $DOWNLOAD/$f. Is this Mac online? If so, a new release may still be on its way: try again in a few minutes."
	done
	(cd "$new" && shasum -a 256 -c "$pack.sha256" >/dev/null 2>&1) || die "the download is damaged. Run this again."
	mkdir "$new/app"
	tar -xzf "$new/$pack" -C "$new/app" || die "can't unpack the download. Run this again."
	version=$("$new/app/404-agent" --version) || die "this Mac can't run 404-agent. It needs macOS 13 or newer."
	# A running 404-agent keeps the files it has open.
	rm -rf "$APP"
	mv "$new/app" "$APP"
	ln -sf "$APP/404-agent" "$BIN/404-agent"
	say "Installed 404-agent $version."
	add_to_path
}

# A Mac doesn't have ~/.local/bin on its PATH.
add_to_path() {
	case ":$PATH:" in *":$BIN:"*) return ;; esac
	if [ "$BIN" != "$HOME/.local/bin" ]; then say "Add $BIN to your PATH to run it by name."; return; fi
	case "${SHELL:-}" in
	*/zsh) profile="${ZDOTDIR:-$HOME}/.zprofile" ;;
	*/bash)
		# bash only reads the first of these, so a new one would hide the person's own.
		for profile in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile" ""; do [ ! -e "$profile" ] || break; done
		[ -n "$profile" ] || profile="$HOME/.bash_profile"
		;;
	*) say "Add $BIN to your PATH to run it by name."; return ;;
	esac
	line='export PATH="$HOME/.local/bin:$PATH"'
	grep -qsF "$line" "$profile" || printf '\n# Added by 404-agent\n%s\n' "$line" >>"$profile"
	say "Added $BIN to your PATH in $profile. Open a new terminal, or run this in this one:  $line"
}

linux() {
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
}

main "$@"
