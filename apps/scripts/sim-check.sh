#!/bin/bash
# sim-check.sh <derived data> <output folder>: the screens of CloudSetupUITests on a small and a large iPhone.
set -uo pipefail
derived=$1 shots=$2; root="$(cd "$(dirname "$0")/../.." && pwd)"; failed=0
mkdir -p "$shots"
runtime=$(xcrun simctl list runtimes | grep -oE 'com.apple.CoreSimulator.SimRuntime.iOS-18-[0-9]+' | tail -1)
screens() { # <phone> <device id> <group> <server args> <tests…>
  local name="$1-$3" id=$2 args=$4; shift 4
  local fifo out only=() t code; fifo=$(mktemp -u); mkfifo "$fifo"; out=$(mktemp)
  for t in "$@"; do only+=("-only-testing:LocalMuseiOSUITests/TodoUITests/$t"); done
  (cd "$root/server" && exec bun test/support/serve-for-clients.ts $args) >"$out" 2>/dev/null <"$fifo" &
  local server=$!; exec 4>"$fifo"
  for _ in $(seq 1 240); do grep -q '^{' "$out" && break; sleep 0.25; done
  (cd "$root/apps" && TEST_RUNNER_KREWBOT_UI_TEST_SERVER="$(grep -m1 '^{' "$out")" perl -e 'alarm 900; exec @ARGV' xcodebuild test-without-building \
    -project LocalMuse.xcodeproj -scheme LocalMuseiOS -destination "id=$id" -derivedDataPath "$derived" \
    -parallel-testing-enabled NO -resultBundlePath "$RUNNER_TEMP/$name.xcresult" "${only[@]}" 4>&-) >"$RUNNER_TEMP/$name.log" 2>&1
  code=$?; exec 4>&-; kill $server 2>/dev/null; rm -f "$fifo"
  echo "== $name: exit $code"; grep -E "^PRESS |Test Case .*(passed|failed|skipped)|error:" "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || tail -25 "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || failed=1
  xcrun xcresulttool export attachments --path "$RUNNER_TEMP/$name.xcresult" --output-path "$RUNNER_TEMP/$name" >/dev/null
  python3 "$root/apps/scripts/sim-check-names.py" "$RUNNER_TEMP/$name" "$shots" "$name"
}
device=iPhone-16; [ "$LOOK" != large ] || device=iPhone-SE-3rd-generation
id=$(xcrun simctl create check "com.apple.CoreSimulator.SimDeviceType.$device" "$runtime") || exit 1
xcrun simctl bootstatus "$id" -b >/dev/null
sleep 240
xcrun simctl launch "$id" com.apple.Preferences >/dev/null; sleep 20
[ "$LOOK" != dark ] || xcrun simctl ui "$id" appearance dark
[ "$LOOK" != large ] || xcrun simctl ui "$id" content_size accessibility-large
slow=first:testASlowPressOnAnAnswerIsNeverLost
case "$LOOK" in
  dark) tests="$slow $slow $slow first:testTheQuestionsAboutOneNoticeAndTheOldThings first:testTheQuestionsAboutOneNoticeAndTheOldThings full:testNowIsOnTopAndNotMeAddsWhatToDo";;
  light) tests="$slow $slow $slow";;
  large) tests="full:testChooseWhichOldOnesToCloseAndBringOneBack";;
esac
for t in $tests; do
  export TEST_RUNNER_KREWBOT_TODO=${t%%:*}
  n=$((${n:-0}+1)); screens "$LOOK" "$id" "$n-${t#*:}" "--seed --phone --todo=${t%%:*}" "${t#*:}"
done
exit $failed
