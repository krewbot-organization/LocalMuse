#!/usr/bin/env bash
# Signs the server binaries in KrewBot.app/Contents/Resources/server, inside out, with the hardened runtime.
# Xcode signs the app but not these, and `bun build --compile` leaves Bun's own signature in them, broken by
# the appended app. A valid signature of ours matters beyond notarization: the Keychain items the server
# writes trust the program that wrote them, by its designated requirement (identifier + team), so later
# builds signed the same way keep access without asking.
# Usage: sign-server.sh <server dir> <identity, or - for ad hoc> [--timestamp]
set -euo pipefail
dir="${1:?usage: sign-server.sh <server dir> <identity> [--timestamp]}"
identity="${2:?usage: sign-server.sh <server dir> <identity> [--timestamp]}"
timestamp="--timestamp=none"
[ "${3:-}" = "--timestamp" ] && timestamp="--timestamp"
here="$(cd "$(dirname "$0")/.." && pwd)"
server_entitlements="$here/Mac/Server.entitlements"

# Only a signature that still verifies, by a Developer ID, with a timestamp (claude, by Anthropic) is kept.
developer_id_signed() {
  local info
  codesign --verify --strict "$1" 2>/dev/null || return 1
  info="$(codesign -dvv "$1" 2>&1)" || return 1
  grep -q '^Authority=Developer ID Application' <<<"$info" && grep -q 'flags=.*runtime' <<<"$info" \
    && grep -q '^Timestamp=' <<<"$info"
}

for bin in "$dir"/*; do
  [ -f "$bin" ] && [ -x "$bin" ] || continue
  if developer_id_signed "$bin"; then
    echo "keeping the existing Developer ID signature: $(basename "$bin")"
    continue
  fi
  case "$(basename "$bin")" in
    # Go: no JIT, no extra entitlements.
    krewbot-tailscale) codesign --force --options runtime "$timestamp" --sign "$identity" "$bin" ;;
    # Bun-compiled (krewbot-server, opencode): JavaScriptCore's JIT and Bun's FFI need the entitlements.
    *) codesign --force --options runtime "$timestamp" --entitlements "$server_entitlements" --sign "$identity" "$bin" ;;
  esac
  echo "signed $(basename "$bin")"
done
