#!/usr/bin/env bash
# Fails unless every Mach-O file in the app (its executable, frameworks, the bundled server and helpers) has both an
# arm64 and an x86_64 slice: one KrewBot.app for every Mac (llama-server, its dylibs and ds4-server: arm64 only). Usage: check-universal.sh KrewBot.app
set -euo pipefail
app=${1:?usage: check-universal.sh KrewBot.app}
bad=0 n=0
while IFS= read -r -d '' f; do
  archs="$(lipo -archs "$f" 2>/dev/null)" || continue # not Mach-O
  n=$((n + 1))
  wants=(arm64 x86_64)
  # llama-server, its dylibs and ds4-server ("Run on this Mac") are Apple Silicon only: an Intel Mac reports the
  # feature unavailable.
  [[ "$f" == */Contents/Resources/server/llama/* || "$f" == */Contents/Resources/server/ds4/* ]] && wants=(arm64)
  for want in "${wants[@]}"; do
    [[ " $archs " == *" $want "* ]] || { echo "${f#"$app"/}: $archs (no $want)" >&2; bad=1; }
  done
done < <(find "$app" -type f -perm -u+x -print0)
[ "$n" -gt 0 ] || { echo "no binaries found in $app" >&2; exit 1; }
[ "$bad" = 0 ] || exit 1
echo "universal: $n binaries, all arm64 + x86_64"
