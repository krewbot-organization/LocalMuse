#!/bin/bash
# `swift test` (args passed on) that never hangs: when it prints nothing for QUIET seconds (default 300; a cold
# build is quiet a while, tests print as each starts and ends), it's stopped, the test that hung named, exit 1.
# A blocked await in one test otherwise stalls the whole run with no error.
set -uo pipefail
cd "$(dirname "$0")/../LocalMuseCore"
quiet=${QUIET:-300}
log=$(mktemp)
trap 'rm -f "$log"' EXIT
# A terminal (script) so xctest prints each line as it happens, not in blocks: the last "started" is the hung test.
script -q "$log" swift test "$@" &
pid=$!
while kill -0 "$pid" 2>/dev/null; do
  sleep 5
  if (( $(date +%s) - $(stat -f %m "$log") > quiet )); then
    hung=$(grep "' started" "$log" | tail -1 | sed -E "s/.*-\[(.*)\]' started.*/\1/")
    echo "swift-test.sh: nothing printed for ${quiet}s; stopped. Hung: ${hung:-the build}" >&2
    pkill -P "$pid"; pkill -f "[L]ocalMuseCorePackageTests.xctest"; kill "$pid" 2>/dev/null
    exit 1
  fi
done
wait "$pid"
