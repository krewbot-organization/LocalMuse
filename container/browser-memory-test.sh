#!/bin/sh
# The browser's memory cap on a real hosted kernel: Chromium's pages grow without end while a stand-in server measures
# how late its 100 ms timer fires. With the cap (browser-cgroup.sh) the kernel kills inside Chromium and the timer
# stays on time; without it (`--no-cap`) the machine thrashes and the timer stalls, as on a 2 GB hosted assistant
# (2026-12-04, 2026-12-20). Runs as root inside a throwaway machine of the image, 2 GB (a hosted machine's kernel; Docker
# on a cgroup v2 host has no v1 memory controller):
#
#   fly machine run <image> --vm-size shared-cpu-2x --vm-memory 2048 --entrypoint "sleep infinity" -a <throwaway app>
#   fly machine exec <id> "sh /tmp/browser-memory-test.sh" (copied in first, with browser-cgroup.sh)
#
# Passes (exit 0) when the late timer stays under MAX_LAG_MS and the cgroup saw its limit hit; prints the numbers.
set -u
HERE=$(dirname "$0")
SECONDS_RUN=${SECONDS_RUN:-90}
MAX_LAG_MS=${MAX_LAG_MS:-2000}
CAP=1
[ "${1:-}" = --no-cap ] && CAP=0
CG=/sys/fs/cgroup/memory/krewbot-browser
CHROME=$(ls /opt/ms-playwright/chromium-*/chrome-linux64/chrome 2>/dev/null | head -1)
[ -x "$CHROME" ] || { echo "no Chromium in the image"; exit 2; }

if [ $CAP = 1 ]; then
  sh "$HERE/browser-cgroup.sh" root || exit 2
  JOIN="echo \$\$ > $CG/cgroup.procs;"
else
  JOIN=""
fi

# The stand-in server: serves the growing page (the image's Chromium blocks file:// pages) and runs a 100 ms timer;
# the worst lateness is written every tick.
cat >/tmp/lag.ts <<'EOF'
const page =
  "<script>let a=[];setInterval(()=>{for(let i=0;i<10;i++)a.push(new Float64Array(5e6).fill(Math.random()))},200)</script>";
Bun.serve({ hostname: "127.0.0.1", port: 8137, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
let last = performance.now(), worst = 0;
setInterval(() => {
  const now = performance.now();
  worst = Math.max(worst, now - last - 100);
  last = now;
  Bun.write("/tmp/lag", String(Math.round(worst)));
}, 100);
EOF
bun /tmp/lag.ts &
LAG=$!

sleep 2
# A page allocating ~2 GB a second and keeping it (headless Chromium takes one): far past 2 GB.
PAGE=http://127.0.0.1:8137/
sh -c "$JOIN exec nice -n 10 \"\$0\" \"\$@\"" "$CHROME" --headless=new --no-sandbox --disable-gpu --user-data-dir=/tmp/cap-profile --remote-debugging-port=9333 \
  --no-first-run "$PAGE" >/tmp/chrome.log 2>&1 &
CHROMEPID=$!

min_avail=999999
i=0
while [ $i -lt "$SECONDS_RUN" ]; do
  sleep 1
  avail=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
  [ "$avail" -lt "$min_avail" ] && min_avail=$avail
  i=$((i + 1))
done
lag=$(cat /tmp/lag 2>/dev/null || echo 999999)
kill -9 $CHROMEPID $LAG 2>/dev/null
pkill -9 -f cap-profile 2>/dev/null
failcnt=$( [ $CAP = 1 ] && cat $CG/memory.failcnt || echo -)
peak=$( [ $CAP = 1 ] && awk "{print int(\$1/1048576)}" $CG/memory.max_usage_in_bytes || echo -)
ooms=$( [ $CAP = 1 ] && awk '/^oom_kill / {print $2}' $CG/memory.oom_control || echo -)
pressure=$(awk '/^full/ {print $2}' /proc/pressure/memory)
echo "cap=$CAP worst_timer_lag_ms=$lag min_available_mb=$min_avail cgroup_peak_mb=$peak cgroup_failcnt=$failcnt cgroup_oom_kills=$ooms memory_$pressure"
[ "$lag" -lt "$MAX_LAG_MS" ] && { [ $CAP = 0 ] || [ "$failcnt" -gt 0 ]; } && { echo PASS; exit 0; }
echo FAIL
exit 1
