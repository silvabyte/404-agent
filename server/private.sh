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
  ask "no password, deleting" "$server/stats.json?app=x" 401 -X DELETE
  ask "wrong password, deleting" "$server/stats.json?app=x" '401|429' -X DELETE -u x:wrong
  for path in /stats /stats.json /stats/ '/stats.json?days=365' /stats/export; do
    ask "no password" "$server$path" 401
    ask "wrong password" "$server$path" '401|429' -u x:wrong
    ask "made-up sign-in" "$server$path" 401 -H 'cf-access-jwt-assertion: a.b.c'
  done
done
signin() { # what, url, curl arguments. Access must send them to its sign-in page.
  local what=$1 url=$2 got; shift 2
  got=$(curl -s -m 20 -o /dev/null -w '%{http_code} %{redirect_url}' "$@" "$url")
  if [[ $got =~ ^302\ https://[a-z0-9-]+\.cloudflareaccess\.com/cdn-cgi/access/login/ ]]; then echo "ok  302 $url goes to the sign-in page ($what)"; else echo "FAILED: $url gave ${got%%\?*}, not the sign-in page ($what)"; bad=1; fi
}
if [ -n "${DASHBOARD:-}" ]; then
  for path in / /stats /stats.json /health; do
    signin "no sign-in" "$DASHBOARD$path"
    signin "made-up sign-in" "$DASHBOARD$path" -H 'cf-access-jwt-assertion: a.b.c' -H 'cookie: CF_Authorization=a.b.c'
  done
fi
exit $bad
