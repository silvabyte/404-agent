#!/usr/bin/env bash
# The settings that keep a job on the Beelink out of Mat's home, where it runs as Mat:
#   .github/scripts/own-home.sh DIR >> "$GITHUB_ENV"
# Everything a program would keep in the home or in /tmp goes in DIR, which the runner empties after each job. Without the
# session's sockets, a job can't reach the services that run there (systemctl --user). This is for accidents. It doesn't
# hold back code that means harm, so code from strangers never runs there (AGENTS.md, "Where CI runs").
set -euo pipefail
home=$1/home
mkdir -p "$home"/{.config,.cache,.local/share,.local/state} "$1/tmp"
mkdir -p -m 700 "$home/run"
cat <<END
HOME=$home
XDG_CONFIG_HOME=$home/.config
XDG_CACHE_HOME=$home/.cache
XDG_DATA_HOME=$home/.local/share
XDG_STATE_HOME=$home/.local/state
XDG_RUNTIME_DIR=$home/run
DBUS_SESSION_BUS_ADDRESS=unix:path=$home/run/bus
TMPDIR=$1/tmp
GITHUB_TOKEN=
SP404_AGENT_TEST=1
END
