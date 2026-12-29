#!/usr/bin/env bash
# Ask for the usage stats the way a stranger would, on every address the server has. Fails if any of them answers.
#   server/private.sh https://mcp.404agent.dev https://404-agent-mcp.<you>.workers.dev
#   DASHBOARD=https://stats.404agent.dev server/private.sh ...     also checks the dashboard sends strangers to sign in
set -uo pipefail
bad=0
ask() { # what, url, the status it must have, curl arguments
  local what=$1 url=$2 want=$3 got; shift 3
  got=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$@" "$url")
  if [[ $got =~ ^($want)$ ]]; then echo "ok  $got $url ($what)"; else echo "FAILED: $url gave $got, not $want ($what)"; bad=1; fi
}
for server in "$@"; do
  for path in /stats /stats.json /stats/ '/stats.json?days=365'; do
    ask "no password" "$server$path" 401
    ask "wrong password" "$server$path" '401|429' -u x:wrong
    ask "made-up sign-in" "$server$path" 401 -H 'cf-access-jwt-assertion: a.b.c'
  done
done
if [ -n "${DASHBOARD:-}" ]; then
  for path in / /stats /stats.json /health; do
    ask "no sign-in" "$DASHBOARD$path" '302|403'
    ask "made-up sign-in" "$DASHBOARD$path" '302|403' -H 'cf-access-jwt-assertion: a.b.c' -H 'cookie: CF_Authorization=a.b.c'
  done
fi
exit $bad
