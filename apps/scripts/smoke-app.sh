#!/usr/bin/env bash
# Checks a built KrewBot.app the way a user gets it: every program the server needs is inside and runs,
# and opening the app in Host mode brings its bundled server up. The source checkout isn't used, so a
# file missing from the bundle fails here instead of at launch on someone's Mac.
# Usage: smoke-app.sh <KrewBot.app>
set -euo pipefail
app="${1:?usage: smoke-app.sh <KrewBot.app>}"
app="$(cd "$(dirname "$app")" && pwd)/$(basename "$app")"
server="$app/Contents/Resources/server"
port=47110 # ServerController.port

fail() { echo "smoke: $*" >&2; exit 1; }

# The programs ServerController hands to the server.
for bin in krewbot-server claude opencode krewbot-tailscale krewbot-disclaim; do
  test -x "$server/$bin" || fail "$bin is missing from the bundle"
done
"$server/claude" --version >/dev/null || fail "the bundled claude doesn't run"
"$server/opencode" --version >/dev/null || fail "the bundled opencode doesn't run"
"$server/krewbot-disclaim" /usr/bin/true || fail "the bundled krewbot-disclaim doesn't run"
# The server's logo helper (server/src/compiled.ts): the only process that loads resvgjs.node, and its failure is silent.
logo='<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>'
png="$("$server/krewbot-server" render-logo width 64 <<<"$logo" | head -c 4 | xxd -p)" || true
[ "$png" = 89504e47 ] || fail "the bundled server doesn't draw logos"

# Open the app as a user would, already set to Host mode (the first-launch choice).
curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1 && fail "something already answers on port $port"
defaults write com.krewbot.mac appMode host
open -n "$app"
trap 'pkill -f "$app/Contents/MacOS/" || true; pkill -f "$server/krewbot-server" || true' EXIT
for _ in $(seq 1 120); do
  if health="$(curl -fsS "http://127.0.0.1:$port/health" 2>/dev/null)"; then
    echo "smoke: the app's server is up: $health"
    pgrep -f "$server/krewbot-server" >/dev/null || fail "something answered, but not the bundled server"
    exit 0
  fi
  sleep 1
done
tail -n 40 "$HOME/Library/Logs/KrewBot/server.log" >&2 2>/dev/null || true
fail "the app's server didn't answer on port $port within 2 minutes"
