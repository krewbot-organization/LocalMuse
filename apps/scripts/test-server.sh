# Sourced by ui-tests.sh and screenshots.sh (from apps/): run the apps' UI tests against a fresh KrewBot
# test server (the real server with a scripted model).
#   run <scheme> <destination>
# SERVER_ARGS: serve-for-clients.ts flags (default --seed). XCODEBUILD_FLAGS: extra xcodebuild flags.
# KREWBOT_SEED_BROWSER=1 also seeds a live browser (it starts Chrome on this Mac); without it the
# live-browser tests skip.
# TEST_RUNNER_* variables in the environment reach the tests (xcodebuild passes them on).
DERIVED="${DERIVED_DATA:-$PWD/.build-uitests}"

run() {
  local scheme="$1" dest="$2" out
  out="$(mktemp)"
  # The server stops when its stdin closes: keep a pipe open for it until this run returns.
  local fifo="$(mktemp -u)"; mkfifo "$fifo"
  (cd ../server && exec bun test/support/serve-for-clients.ts ${SERVER_ARGS:---seed}) >"$out" 2>/dev/null <"$fifo" &
  local pid=$!
  exec 4>"$fifo"
  trap 'exec 4>&-; kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true; rm -f "$fifo"' RETURN
  # Up to two minutes: beside a Simulator that has just started, everything is slow.
  for _ in $(seq 1 480); do grep -q '^{' "$out" && break; sleep 0.25; done
  local info
  info="$(grep -m1 '^{' "$out")" || { echo "test server didn't start"; return 1; }
  TEST_RUNNER_KREWBOT_UI_TEST_SERVER="$info" xcodebuild test -project LocalMuse.xcodeproj -scheme "$scheme" \
    -destination "$dest" -derivedDataPath "$DERIVED" ${XCODEBUILD_FLAGS:-} 4>&-
}
