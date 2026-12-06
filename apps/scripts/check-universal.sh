#!/usr/bin/env bash
# Fails unless every Mach-O file in the app (its executable, frameworks, the bundled server and helpers) has both an
# arm64 and an x86_64 slice: one KrewBot.app for every Mac. Usage: check-universal.sh KrewBot.app
set -euo pipefail
app=${1:?usage: check-universal.sh KrewBot.app}
bad=0 n=0
while IFS= read -r -d '' f; do
  archs="$(lipo -archs "$f" 2>/dev/null)" || continue # not Mach-O
  n=$((n + 1))
  for want in arm64 x86_64; do
    [[ " $archs " == *" $want "* ]] || { echo "${f#"$app"/}: $archs (no $want)" >&2; bad=1; }
  done
done < <(find "$app" -type f -perm -u+x -print0)
[ "$n" -gt 0 ] || { echo "no binaries found in $app" >&2; exit 1; }
[ "$bad" = 0 ] || exit 1
echo "universal: $n binaries, all arm64 + x86_64"
