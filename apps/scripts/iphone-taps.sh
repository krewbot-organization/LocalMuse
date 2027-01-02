#!/bin/bash
# CI's three iPhone UI tests: taps on the system's own controls (the back button, a swipe's buttons, the list beside the
# chat on a large iPhone held sideways). They fail when a gesture of the app takes the touches away.
#   apps/scripts/iphone-taps.sh start   build, start a Simulator and open the app in it
#   apps/scripts/iphone-taps.sh test    the three tests, in that Simulator
# Exit 1: a test failed (or the build). Exit 3: the Simulator itself didn't work, and no test says anything.
# Exit 4: the app stopped answering, so its test says nothing; that needs a look.
set -uo pipefail
cd "$(dirname "$0")/.."
source scripts/test-server.sh
work="${RUNNER_TEMP:-/tmp}/iphone-taps"; mkdir -p "$work"
export SERVER_ARGS="--seed --phone"

simulator() { echo "::error title=The Simulator failed, not a test::$1 The three tests say nothing about the app; run the job again."; exit 3; }
# ui <name> <minutes> <tests…>: runs them; the log is $work/<name>.log.
ui() {
  local name=$1 minutes=$2 t only=""; shift 2
  for t in "$@"; do only+=" -only-testing:LocalMuseiOSUITests/$t"; done
  rm -rf "$work/$name.xcresult"
  # A hung Simulator never returns: stopped after that long.
  ( sleep $((minutes * 60)); pkill -f "xcodebuild test.*$name.xcresult" ) >/dev/null 2>&1 & local cap=$!
  # Where the app stands, every 30 s: if it stops answering, these say in what.
  ( while sleep 30; do pid=$(pgrep -x KrewBot | tail -1); [ -n "$pid" ] && sudo -n sample "$pid" 1 -file "$work/$name-$(date +%H%M%S).sample.txt"; done ) >/dev/null 2>&1 & local watch=$!
  # In a shell of its own: what run() leaves to clean up is done there.
  (XCODEBUILD_FLAGS="-parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO ARCHS=$(uname -m) -resultBundlePath $work/$name.xcresult$only" \
    run LocalMuseiOS "id=$(cat "$work/device")") >"$work/$name.log" 2>&1
  local code=$?; kill $cap $watch 2>/dev/null; wait $cap $watch 2>/dev/null
  grep -E "Test Case .*(passed|failed|skipped)|error:" "$work/$name.log" | sort -u | cut -c1-300
  return $code
}

case "${1:-}" in
  start)
    xcodegen -q || exit 1
    xcodebuild -project LocalMuse.xcodeproj -scheme LocalMuseiOS -destination "generic/platform=iOS Simulator" \
      -derivedDataPath "$DERIVED" build-for-testing CODE_SIGNING_ALLOWED=NO ARCHS="$(uname -m)" -quiet || exit 1
    runtime=$(xcrun simctl list runtimes | grep -oE 'com.apple.CoreSimulator.SimRuntime.iOS-18-[0-9]+' | tail -1)
    id=$(xcrun simctl create iphone-taps com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro-Max "$runtime") || simulator "It couldn't be created."
    echo "$id" >"$work/device"
    for try in 1 2; do
      perl -e 'alarm 900; exec @ARGV' xcrun simctl bootstatus "$id" -b | tail -2
      [ "${PIPESTATUS[0]}" = 0 ] && break
      [ $try = 2 ] && simulator "It didn't start."
      xcrun simctl shutdown "$id"; xcrun simctl erase "$id"
    done
    # Just started it's very slow: a second try counts as well.
    ui ready-1 12 SimulatorReadyUITests/testTheAppOpens || ui ready-2 12 SimulatorReadyUITests/testTheAppOpens ||
      { tail -25 "$work/ready-2.log" | cut -c1-300; simulator "The app didn't open in it, twice. (If that happens every time, look at the app's start.)"; }
    ;;
  test)
    P=PhoneUITests
    if ui taps 20 $P/testSpaceShowsAndKeepsItsState $P/testFeedSwipeHides $P/testTheListOpensPagesOnALargePhoneHeldSideways; then
      # A skipped test would pass unseen.
      [ "$(grep -cE "^Test Case .* passed" "$work/taps.log")" = 3 ] && exit 0
      echo "::error title=iPhone test didn't run::Not all three tests ran."; exit 1
    fi
    failed=$(grep -oE "PhoneUITests test[A-Za-z]+\]' failed" "$work/taps.log" | grep -oE "test[A-Za-z]+" | sort -u | paste -sd ' ' -)
    if grep -q "Timed out while evaluating UI query" "$work/taps.log"; then
      echo "::error title=The app stopped answering, no result::$failed. The app or the Simulator: the .sample.txt files of this run say where the app stood."; exit 4
    fi
    if [ -n "$failed" ] && ! grep -qE "Failed to initialize for UI testing|Timed out waiting for AX loaded" "$work/taps.log"; then
      echo "::error title=iPhone test failed::$failed. A tap on one of the system's own controls did nothing, or what it opens has changed."; exit 1
    fi
    tail -25 "$work/taps.log" | cut -c1-300
    simulator "It stopped answering during the tests."
    ;;
  *) echo "usage: $0 start|test"; exit 2 ;;
esac
