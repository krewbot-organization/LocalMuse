#!/bin/sh
# The browser's memory cap (hosted): a v1 memory cgroup the server starts Chrome in (chrome.ts, BROWSER_CGROUP),
# limited to the machine's memory less RESERVE_MB for everything else (the server, the engines, storage). Over the
# limit, the kernel reclaims and kills inside Chrome only, its renderers first: a page-heavy session can no longer
# thrash the whole machine and stall the server (a 2 GB assistant, 2026-12-04 and 2026-12-20). Run as root before the
# server starts; where there's no writable v1 memory controller (self-hosted Docker, cgroup v2 only), it does nothing
# and Chrome runs uncapped, as before.
#
# Usage: browser-cgroup.sh [user]   (user: who may put processes in it; default krewbot)
# Environment, for tests: CGROUP_MEMORY (default /sys/fs/cgroup/memory), MEMINFO (default /proc/meminfo).
set -u
RESERVE_MB=800
MEM=${CGROUP_MEMORY:-/sys/fs/cgroup/memory}
MEMINFO=${MEMINFO:-/proc/meminfo}
USER_NAME=${1:-krewbot}
DIR=$MEM/krewbot-browser

[ -w "$MEM" ] && [ -f "$MEM/memory.limit_in_bytes" ] || { echo "browser memory cap: none (no v1 memory cgroup)"; exit 0; }
total_kb=$(awk '/^MemTotal:/ {print $2}' "$MEMINFO")
[ -n "$total_kb" ] || { echo "browser memory cap: none (no MemTotal)"; exit 0; }
limit_mb=$((total_kb / 1024 - RESERVE_MB))
# A machine too small to spare RESERVE_MB: no cap rather than a browser that can't start.
[ "$limit_mb" -ge 256 ] || { echo "browser memory cap: none (${total_kb} kB is too little)"; exit 0; }
mkdir -p "$DIR" || exit 0
echo $((limit_mb * 1024 * 1024)) >"$DIR/memory.limit_in_bytes" || { echo "browser memory cap: none (limit refused)"; exit 0; }
# The server (not root) moves Chrome in: it may write the cgroup's process lists, nothing else.
if [ "$(id -u)" = 0 ]; then chown "$USER_NAME" "$DIR/cgroup.procs" "$DIR/tasks" 2>/dev/null || true; fi
echo "browser memory cap: ${limit_mb} MB"
