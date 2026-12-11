#!/usr/bin/env bash
# Signs the server binaries in KrewBot.app/Contents/Resources/server, inside out, with the hardened runtime
# (the .node addons too: krewbot-server loads them from here, with library validation on).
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
# An ad hoc signature has no team, and the hardened runtime's library validation refuses an addon of no team
# (ad hoc builds are never notarized): those run without it.
runtime=(--options runtime)
[ "$identity" = "-" ] && runtime=()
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
    # Go: no JIT, no extra entitlements. The server's native addons: signed by the same team, which library
    # validation (on: no disable-library-validation, audit #28) requires before krewbot-server may load them.
    krewbot-tailscale | krewbot-disclaim | *.node) codesign --force ${runtime[@]+"${runtime[@]}"} "$timestamp" --sign "$identity" "$bin" ;;
    # Bun-compiled (krewbot-server, opencode): JavaScriptCore's JIT and Bun's FFI need the entitlements.
    *) codesign --force ${runtime[@]+"${runtime[@]}"} "$timestamp" --entitlements "$server_entitlements" --sign "$identity" "$bin" ;;
  esac
  echo "signed $(basename "$bin")"
done

# llama-server ("Run on this Mac", arm64 only): any dylibs first (a static build has none), then the binary that
# loads them, all with the app's team (library validation), plain hardened runtime (no JIT).
if [ -d "$dir/llama" ]; then
  for lib in "$dir"/llama/*.dylib "$dir/llama/llama-server"; do
    [ -f "$lib" ] || continue
    codesign --force ${runtime[@]+"${runtime[@]}"} "$timestamp" --sign "$identity" "$lib"
  done
  echo "signed llama/"
fi
# ds4-server, the same way: one binary on system libraries only (its Metal shaders are resources, sealed with the app).
if [ -f "$dir/ds4/ds4-server" ]; then
  codesign --force ${runtime[@]+"${runtime[@]}"} "$timestamp" --sign "$identity" "$dir/ds4/ds4-server"
  echo "signed ds4/"
fi
