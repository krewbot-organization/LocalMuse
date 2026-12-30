#!/bin/bash
# sim-check.sh <derived data> <output folder>: the screens of CloudSetupUITests on a small and a large iPhone.
set -uo pipefail
derived=$1 shots=$2; root="$(cd "$(dirname "$0")/../.." && pwd)"; failed=0
mkdir -p "$shots"
runtime=$(xcrun simctl list runtimes | grep -oE 'com.apple.CoreSimulator.SimRuntime.iOS-18-[0-9]+' | tail -1)
screens() { # <phone> <device id> <group> <server args> <tests…>
  local name="$1-$3" id=$2 args=$4; shift 4
  local fifo out only=() t code; fifo=$(mktemp -u); mkfifo "$fifo"; out=$(mktemp)
  for t in "$@"; do only+=("-only-testing:LocalMuseiOSUITests/CloudSetupUITests/$t"); done
  (cd "$root/server" && exec bun test/support/serve-for-clients.ts $args) >"$out" 2>/dev/null <"$fifo" &
  local server=$!; exec 4>"$fifo"
  for _ in $(seq 1 240); do grep -q '^{' "$out" && break; sleep 0.25; done
  (cd "$root/apps" && TEST_RUNNER_KREWBOT_UI_TEST_SERVER="$(grep -m1 '^{' "$out")" perl -e 'alarm 900; exec @ARGV' xcodebuild test-without-building \
    -project LocalMuse.xcodeproj -scheme LocalMuseiOS -destination "id=$id" -derivedDataPath "$derived" \
    -parallel-testing-enabled NO -resultBundlePath "$RUNNER_TEMP/$name.xcresult" "${only[@]}" 4>&-) >"$RUNNER_TEMP/$name.log" 2>&1
  code=$?; exec 4>&-; kill $server 2>/dev/null; rm -f "$fifo"
  echo "== $name: exit $code"; grep -E "Test Case .*(passed|failed|skipped)|error:" "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || tail -25 "$RUNNER_TEMP/$name.log" | cut -c1-300
  [ $code = 0 ] || failed=1
  xcrun xcresulttool export attachments --path "$RUNNER_TEMP/$name.xcresult" --output-path "$RUNNER_TEMP/$name" >/dev/null
  python3 "$root/apps/scripts/sim-check-names.py" "$RUNNER_TEMP/$name" "$shots" "$name"
}
for phone in "small iPhone-SE-3rd-generation" "large iPhone-16-Pro-Max"; do
  set -- $phone
  id=$(xcrun simctl create "check-$1" "com.apple.CoreSimulator.SimDeviceType.$2" "$runtime") || exit 1
  xcrun simctl bootstatus "$id" -b >/dev/null
  sleep 180 # a new device is busy for minutes on the Intel runner
  xcrun simctl ui "$id" appearance light
  screens "$1" "$id" room "--seed --phone" testRoomFull testRoomHeld testRoomLate testGetAPrivateServer
  xcrun simctl shutdown "$id"
done
exit $failed
