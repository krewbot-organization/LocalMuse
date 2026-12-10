#!/bin/bash
# Fills KrewBot's copy of the voice calls' speech models (design §16): the apps download them from here, never
# from Hugging Face. Has FluidAudio fetch exactly the files the apps load (VoiceModelsTool), writes their manifest,
# and uploads the set to the krewbot-updates R2 bucket under models/<set>/, served by updates/worker.js.
#
# Idempotent: a set is uploaded once and never changes; if the update server already serves the set's manifest,
# nothing is done. A new FluidAudio version or model change is a new set (VoiceModelSet.version).
#
# Needs: bun's wrangler logged in to the KrewBot Cloudflare account. Run from anywhere:
#   apps/scripts/voice-models.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
pkg="$here/../LocalMuseCore"
updates="$here/../../updates"
set_version=$(sed -nE 's/.*static let version = "([^"]+)".*/\1/p' "$pkg/Sources/LocalMuseVoice/VoiceModels.swift")
base=$(sed -nE 's|.*static let base = URL\(string: "([^"]+)"\).*|\1|p' "$pkg/Sources/LocalMuseVoice/VoiceModels.swift")
[ -n "$set_version" ] && [ -n "$base" ] || { echo "voice-models.sh: couldn't read the set's version or base URL" >&2; exit 1; }

if curl -fsS -o /dev/null "$base$set_version/manifest.json"; then
  echo "Set $set_version is already served at $base$set_version/; nothing to do."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$pkg" && swift build -c release --product VoiceModelsTool)
"$pkg/.build/release/VoiceModelsTool" "$work/set"

# The apps use only the manifest they pin: keep its copy, and pin its hash, in the release that uses the set.
mkdir -p "$updates/models/$set_version"
cp "$work/set/manifest.json" "$updates/models/$set_version/manifest.json"
echo "Pin VoiceModelSet.manifestSHA256 = $(shasum -a 256 "$work/set/manifest.json" | cut -d' ' -f1); commit updates/models/$set_version/manifest.json with it."

export PATH="$HOME/.bun/bin:$PATH"
# Wrangler keeps a .wrangler cache in its working directory: run it from the Worker's folder.
cd "$updates"
# The manifest goes last, so a set the apps can see is always complete.
(cd "$work/set" && find . -type f ! -name manifest.json | sed 's|^\./||' | sort) | while read -r f; do
  echo "↑ $f"
  wrangler r2 object put "krewbot-updates/models/$set_version/$f" --file "$work/set/$f" --remote >/dev/null
done
wrangler r2 object put "krewbot-updates/models/$set_version/manifest.json" --file "$work/set/manifest.json" \
  --content-type application/json --remote >/dev/null
curl -fsS -o /dev/null "$base$set_version/manifest.json" && echo "Set $set_version uploaded and served."
