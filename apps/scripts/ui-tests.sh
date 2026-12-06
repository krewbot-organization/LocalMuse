#!/bin/bash
# Runs the apps' UI tests against a seeded KrewBot test server (the real server with a scripted model).
#   apps/scripts/ui-tests.sh [ios|mac|all]   (default: all)
# Each platform gets a fresh server. Needs bun, Xcode and (for iOS) a simulator.
set -euo pipefail
cd "$(dirname "$0")/.."
which="${1:-all}"
IOS_DEST="${IOS_DESTINATION:-platform=iOS Simulator,name=iPhone 16}"
source scripts/test-server.sh

xcodegen -q

if [[ "$which" == ios || "$which" == all ]]; then run LocalMuseiOS "$IOS_DEST"; fi
if [[ "$which" == mac || "$which" == all ]]; then run LocalMuseMac "platform=macOS"; fi
