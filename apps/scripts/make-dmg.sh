#!/usr/bin/env bash
# Packs a built KrewBot.app into a drag-to-Applications .dmg.
# Usage: make-dmg.sh <KrewBot.app> <output.dmg>
set -euo pipefail
app="${1:?usage: make-dmg.sh <KrewBot.app> <output.dmg>}"
out="${2:?usage: make-dmg.sh <KrewBot.app> <output.dmg>}"
# The server must be inside, or the app would look for a source checkout that isn't there.
test -x "$app/Contents/Resources/server/krewbot-server" || { echo "no bundled server in $app (build Release)" >&2; exit 1; }
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -R "$app" "$stage/"
ln -s /Applications "$stage/Applications"
hdiutil create -volname KrewBot -srcfolder "$stage" -format UDZO -ov "$out" >/dev/null
echo "made $out"
