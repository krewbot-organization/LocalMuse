#!/usr/bin/env bash
# Sends a signed .dmg to Apple's notary service, waits for the verdict, and staples the ticket so it opens
# offline too. Authenticates with an App Store Connect API key.
# Usage: ASC_KEY_PATH=… ASC_KEY_ID=… ASC_ISSUER_ID=… notarize.sh <KrewBot.dmg>
set -euo pipefail
dmg="${1:?usage: notarize.sh <file.dmg>}"
: "${ASC_KEY_PATH:?set ASC_KEY_PATH to the .p8 file}" "${ASC_KEY_ID:?set ASC_KEY_ID}" "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}"

result="$(xcrun notarytool submit "$dmg" --key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" \
  --wait --timeout 30m --output-format json)"
echo "$result"
id="$(plutil -extract id raw - <<<"$result")"
status="$(plutil -extract status raw - <<<"$result")"
if [ "$status" != "Accepted" ]; then
  # Apple's log says which file failed and why.
  xcrun notarytool log "$id" --key "$ASC_KEY_PATH" --key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID" || true
  echo "notarization: $status" >&2
  exit 1
fi
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose "$dmg"
echo "notarized $dmg"
