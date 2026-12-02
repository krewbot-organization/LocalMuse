#!/bin/bash
# The voice-call UI test (UITests/iOS/VoiceCallUITests.swift) in the Simulator against the seeded test server.
# The Simulator hears the Mac's microphone, so this speaks a phrase on the Mac's speaker while the test runs, then
# prints the call's log (com.krewbot / voice: the audio session, route and microphone format).
#   apps/scripts/voice-call-test.sh
# The first run asks this Mac to let Simulator use the microphone (allow it).
set -euo pipefail
cd "$(dirname "$0")/.."
IOS_DEST="${IOS_DESTINATION:-platform=iOS Simulator,name=iPhone 16}"
source scripts/test-server.sh
xcodegen -q
DERIVED="${DERIVED_DATA:-$PWD/.build-uitests}"
xcodebuild build-for-testing -project LocalMuse.xcodeproj -scheme LocalMuseiOS -destination "$IOS_DEST" \
  -derivedDataPath "$DERIVED" -quiet

# The test reaches the call about half a minute in; say the phrase every few seconds from then on.
( sleep 25; for _ in $(seq 1 20); do say "What time is it in Tokyo"; sleep 3; done ) &
speaker=$!
trap 'kill $speaker 2>/dev/null || true; pkill -f "say What time" 2>/dev/null || true' EXIT

started="$(date '+%Y-%m-%d %H:%M:%S')"
out="$(mktemp)"
status=0
TEST_RUNNER_KREWBOT_VOICE_TEST=1 XCODEBUILD_FLAGS="-only-testing:LocalMuseiOSUITests/VoiceCallUITests" \
  run LocalMuseiOS "$IOS_DEST" || status=$?
echo "--- the call's log"
# xcodebuild shuts the Simulator down after the test: boot it (no window) to read what the call logged.
name="${IOS_DEST##*name=}"
udid="$(xcrun simctl list devices available | grep -m1 "    $name (" | grep -oE '[0-9A-F-]{36}')"
xcrun simctl boot "$udid" 2>/dev/null || true
xcrun simctl spawn "$udid" log show --start "$started" --style compact \
  --predicate 'subsystem == "com.krewbot" AND category == "voice"' 2>/dev/null | grep -v '^Timestamp' > "$out.log" || true
tail -20 "$out.log"
xcrun simctl shutdown "$udid" 2>/dev/null || true
# Echo cancellation must work: a call that had to restart without it hears its own voice on the speaker.
if grep -q "mic silent with voice processing" "$out.log"; then
  echo "FAIL: the microphone sent nothing with echo cancellation on (the call fell back to no echo cancellation)"
  status=1
fi
exit $status
