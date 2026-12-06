#!/bin/sh
# The "assistant" container of the browser-machine end-to-end test (run.sh): the hosted part of the real image's
# entrypoint (container/Dockerfile): its firewall from the gateway policy (or nothing starts), the firewall's helper
# as root, then the server's user with its virtual screen; the test site on its loopback. The driver is run in it by
# `docker exec` as that user.
set -eu
sh /opt/krewbot/bin/firewall.sh || exit 1
/opt/krewbot/bin/krewbot-netd &
echo 3 > /proc/sys/net/ipv4/tcp_retries2 2>/dev/null || true
chown krewbot:krewbot /data && chmod 0711 /data
exec setpriv --reuid=krewbot --regid=krewbot --init-groups sh -c '
  export HOME=/home/krewbot XAUTHORITY=/home/krewbot/.Xauthority
  rm -f /tmp/.X99-lock "$XAUTHORITY"
  (umask 077 && xauth -q -f "$XAUTHORITY" add :99 . "$(od -An -N16 -tx1 /dev/urandom | tr -d " \n")") || exit 1
  Xvfb :99 -auth "$XAUTHORITY" -screen 0 1280x1024x24 -nolisten tcp >/dev/null 2>&1 &
  bun /opt/e2e/site.js &
  exec sleep infinity
'
