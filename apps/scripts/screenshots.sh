#!/bin/bash
# Takes the README's screenshots, light and dark, from a test server with made-up demo data
# (serve-for-clients.ts --showcase; the seed is server/test/support/seed-showcase.ts).
#   apps/scripts/screenshots.sh [ios|mac|all]   (default: all)
# Writes docs/screenshots/<iphone|mac>-<screen>-<light|dark>.png. Needs bun, Xcode, jq and (for iOS) a simulator.
# The Mac run drives a test copy of the app with the same bundle id: quit your own KrewBot first.
set -euo pipefail
cd "$(dirname "$0")/.."
which="${1:-all}"
IOS_DEVICE="${IOS_DEVICE:-iPhone 16}"
OUT="$PWD/../docs/screenshots"
WORK="$(mktemp -d)"
[[ -n "${KEEP_WORK:-}" ]] && echo "work: $WORK" || trap 'rm -rf "$WORK"' EXIT
source scripts/test-server.sh

xcodegen -q
mkdir -p "$OUT"
export TEST_RUNNER_KREWBOT_SCREENSHOTS=1

# Copies the run's named screenshots (platform-screen) to $OUT as platform-screen-appearance.png, downscaled.
collect() {
  local bundle="$1" appearance="$2" size="$3" dir="$WORK/attachments-$RANDOM"
  xcrun xcresulttool export attachments --path "$bundle" --output-path "$dir" >/dev/null
  local n=0
  while IFS=$'\t' read -r file name; do
    name="${name%.png}"; name="${name%%_*}"  # the export may add a suffix to the suggested name
    sips -Z "$size" "$dir/$file" --out "$OUT/$name-$appearance.png" >/dev/null
    echo "  docs/screenshots/$name-$appearance.png"
    n=$((n + 1))
  done < <(jq -r '.[].attachments[] | select(.suggestedHumanReadableName | test("^(iphone|mac)-")) | [.exportedFileName, .suggestedHumanReadableName] | @tsv' "$dir/manifest.json")
  [[ $n -gt 0 ]] || { echo "no screenshots in $bundle"; return 1; }
}

if [[ "$which" == ios || "$which" == all ]]; then
  udid="$(xcrun simctl list devices available -j | jq -r --arg n "$IOS_DEVICE" '[.devices[][] | select(.name == $n)][0].udid')"
  [[ "$udid" != null ]] || { echo "no simulator named $IOS_DEVICE"; exit 1; }
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" >/dev/null
  # A clean status bar: 9:41, full battery and signal.
  xcrun simctl status_bar "$udid" override --time "9:41" --batteryState charged --batteryLevel 100 \
    --cellularBars 4 --wifiBars 3 --dataNetwork wifi
  for appearance in light dark; do
    echo "iPhone, $appearance:"
    xcrun simctl ui "$udid" appearance "$appearance"
    SERVER_ARGS="--showcase --theme $appearance" \
    XCODEBUILD_FLAGS="-quiet -only-testing:LocalMuseiOSUITests/PhoneUITests/testReadmeScreenshots -resultBundlePath $WORK/ios-$appearance.xcresult" \
      run LocalMuseiOS "platform=iOS Simulator,id=$udid"
    collect "$WORK/ios-$appearance.xcresult" "$appearance" 900
  done
  xcrun simctl status_bar "$udid" clear
  xcrun simctl ui "$udid" appearance light
fi

if [[ "$which" == mac || "$which" == all ]]; then
  for appearance in light dark; do
    echo "Mac, $appearance:"
    # The Mac's own appearance stays as it is: the app takes its look from settings.json (--theme).
    SERVER_ARGS="--showcase --theme $appearance" \
    XCODEBUILD_FLAGS="-quiet -only-testing:LocalMuseMacUITests/MacUITests/testReadmeScreenshots -resultBundlePath $WORK/mac-$appearance.xcresult" \
      run LocalMuseMac "platform=macOS"
    collect "$WORK/mac-$appearance.xcresult" "$appearance" 1200
  done
fi
