#!/bin/bash
# sim-check.sh <derived data> <output folder>: the screens of CloudSetupUITests on a small and a large iPhone.
set -uo pipefail
derived=$1 shots=$2; root="$(cd "$(dirname "$0")/../.." && pwd)"; failed=0
mkdir -p "$shots"
runtime=$(xcrun simctl list runtimes | grep -oE "com.apple.CoreSimulator.SimRuntime.iOS-${OS}-[0-9-]+" | tail -1)
screens() { # <phone> <device id> <group> <server args> <tests…>
  local name="$1-$3" id=$2 args=$4; shift 4
  local fifo out only=() t code; fifo=$(mktemp -u); mkfifo "$fifo"; out=$(mktemp)
  for t in "$@"; do only+=("-only-testing:LocalMuseiOSUITests/$t"); done
  (cd "$root/server" && exec bun test/support/serve-for-clients.ts $args) >"$out" 2>/dev/null <"$fifo" &
  local server=$!; exec 4>"$fifo"
  for _ in $(seq 1 240); do grep -q '^{' "$out" && break; sleep 0.25; done
  (cd "$root/apps" && TEST_RUNNER_KREWBOT_UI_TEST_SERVER="$(grep -m1 '^{' "$out")" perl -e 'alarm 2100; exec @ARGV' xcodebuild test-without-building \
    -project LocalMuse.xcodeproj -scheme LocalMuseiOS -destination "id=$id" -derivedDataPath "$derived" \
    -parallel-testing-enabled NO -resultBundlePath "$RUNNER_TEMP/$name.xcresult" "${only[@]}" 4>&-) >"$RUNNER_TEMP/$name.log" 2>&1
  code=$?; exec 4>&-; kill $server 2>/dev/null; rm -f "$fifo"
  echo "== $name: exit $code"; grep -E "^PRESS|Test Case .*(passed|failed|skipped)|error:" "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || tail -25 "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || failed=1
}

id=$(xcrun simctl create check com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro-Max "$runtime") || exit 1
for i in 1 2; do # the start can hang: give up after 15 minutes, once more from scratch
  perl -e 'alarm 900; exec @ARGV' xcrun simctl bootstatus "$id" -b | tail -3 && [ "${PIPESTATUS[0]}" = 0 ] && break
  echo "the phone didn't start (try $i)"; xcrun simctl shutdown "$id"; xcrun simctl erase "$id"
done
sleep 240
xcrun simctl launch "$id" com.apple.Preferences >/dev/null; sleep 20 # wakes its accessibility service
P=PhoneUITests
echo "-- a first start, to warm up (ignore)"
screens phone "$id" warm "--seed --phone" $P/testASwipeFromTheLeftEdgeOpensTheDrawer; failed=0
all="$P/testALongPressOnAChatNeverOpensIt $P/testASwipeOnAChatClosesTheDrawer"
echo "-- with the fix"
screens phone "$id" after "--seed --phone" $all
screens phone "$id" presses "--seed --phone" PressTrialUITests/testPresses
screens phone "$id" wide "--seed --phone" $P/testALongPressInTheWideListNeverOpensTheChat
echo "-- without it (this should fail)"
f=$failed; TEST_RUNNER_PRESS=now screens phone "$id" before "--seed --phone" $P/testALongPressOnAChatNeverOpensIt; failed=$f
for n in before after presses wide; do xcrun xcresulttool export attachments --path "$RUNNER_TEMP/phone-$n.xcresult" --output-path "$shots/$n" --only-failures >/dev/null 2>&1; done
exit $failed
