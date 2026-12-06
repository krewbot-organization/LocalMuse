#!/bin/sh
# The browser machine's boot (design §14, browser machine), as root: its firewall first (or nothing starts), the
# logins' tmpfs (nothing of a session lands on the disk), the key made the agent's alone, then the virtual screen and
# the agent as user `browser`.
set -eu
sh /opt/krewbot/browser-firewall.sh || { echo "no firewall: not starting" >&2; exit 1; }
ROOT=/run/browser-profile
mkdir -p "$ROOT"
mountpoint -q "$ROOT" || mount -t tmpfs -o size=1536m,mode=0700,nosuid,nodev tmpfs "$ROOT" || { echo "no tmpfs for the logins: not starting" >&2; exit 1; }
[ "$(stat -f -c %T "$ROOT")" = tmpfs ] || { echo "$ROOT isn't a tmpfs: not starting" >&2; exit 1; }
chown browser:browser "$ROOT" && chmod 0700 "$ROOT"
chown browser:browser /run/secrets/browser_key && chmod 0400 /run/secrets/browser_key
chmod 0444 /run/krewbot/browser.json
exec setpriv --reuid=browser --regid=browser --init-groups sh -c '
  export HOME=/home/browser XAUTHORITY=/home/browser/.Xauthority DISPLAY=:99
  rm -f /tmp/.X99-lock "$XAUTHORITY"
  (umask 077 && xauth -q -f "$XAUTHORITY" add :99 . "$(od -An -N16 -tx1 /dev/urandom | tr -d " \n")") || exit 1
  Xvfb :99 -auth "$XAUTHORITY" -screen 0 1280x1024x24 -nolisten tcp >/dev/null 2>&1 &
  exec bun /opt/krewbot/browser-agent.js
'
