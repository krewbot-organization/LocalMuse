#!/usr/bin/env bash
# Signs a built KrewBot.app with a Developer ID for notarization: the hardened runtime and a secure
# timestamp on every executable, inside out (the server binaries through sign-server.sh).
# Usage: sign-mac-app.sh <KrewBot.app> "<Developer ID Application: Name (TEAMID)>" [<profile.provisionprofile>]
#
# With a Developer ID provisioning profile (for com.krewbot.mac), the app gets it embedded and its
# application identifier and team as entitlements: without them the app has no App ID, and Apple can't tie
# its DeviceCheck tokens to the team, so the relay's DeviceCheck calls fail (design §4). No Sign in with Apple
# entitlement: Apple doesn't give it to Developer ID apps, so the Mac signs in on Apple's web page (the cloud's D186).
set -euo pipefail
app="${1:?usage: sign-mac-app.sh <KrewBot.app> <identity> [<profile>]}"
identity="${2:?usage: sign-mac-app.sh <KrewBot.app> <identity> [<profile>]}"
profile="${3:-}"
here="$(cd "$(dirname "$0")/.." && pwd)"
app_entitlements="$here/Mac/LocalMuse.entitlements"

"$here/scripts/sign-server.sh" "$app/Contents/Resources/server" "$identity" --timestamp

if [ -n "$profile" ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  security cms -D -i "$profile" > "$work/profile.plist"
  app_id="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.application-identifier' "$work/profile.plist")"
  team="$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:com.apple.developer.team-identifier' "$work/profile.plist")"
  bundle="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")"
  [ "$app_id" = "$team.$bundle" ] || { echo "the profile is for $app_id, not $team.$bundle" >&2; exit 1; }
  cp "$profile" "$app/Contents/embedded.provisionprofile"
  cp "$app_entitlements" "$work/entitlements.plist"
  /usr/libexec/PlistBuddy -c "Add :com.apple.application-identifier string $app_id" "$work/entitlements.plist"
  /usr/libexec/PlistBuddy -c "Add :com.apple.developer.team-identifier string $team" "$work/entitlements.plist"
  app_entitlements="$work/entitlements.plist"
fi

# Sparkle (updates): its helpers inside out, as Sparkle's docs sign them, then the framework. The Downloader keeps
# its own entitlements.
sparkle="$app/Contents/Frameworks/Sparkle.framework"
if [ -d "$sparkle" ]; then
  b="$sparkle/Versions/B"
  codesign --force --options runtime --timestamp --sign "$identity" "$b/XPCServices/Installer.xpc"
  codesign --force --options runtime --timestamp --preserve-metadata=entitlements --sign "$identity" "$b/XPCServices/Downloader.xpc"
  codesign --force --options runtime --timestamp --sign "$identity" "$b/Autoupdate"
  codesign --force --options runtime --timestamp --sign "$identity" "$b/Updater.app"
  codesign --force --options runtime --timestamp --sign "$identity" "$sparkle"
fi

codesign --force --options runtime --timestamp --entitlements "$app_entitlements" --sign "$identity" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
echo "signed $app"
