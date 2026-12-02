#!/bin/sh
# Xcode Cloud runs this after cloning. The Xcode project isn't committed (XcodeGen generates it from
# apps/project.yml), so generate it here, before Xcode Cloud resolves packages and archives.
set -eu
# LocalMuseCore links LibDataChannel.xcframework (WebRTC for the relay), which isn't committed: build it from
# its pinned sources first (apps/scripts/build-libdatachannel.sh; cmake and ninja, a few minutes). Without it,
# resolving packages fails with "local binary target 'LibDataChannel' … does not contain a binary artifact".
brew install xcodegen cmake ninja
cd "$CI_PRIMARY_REPOSITORY_PATH/apps"
scripts/build-libdatachannel.sh
# The iPhone stays at 1.0, what TestFlight already has (a lower version never shows as an update on testers'
# phones); Xcode Cloud's build number keeps going up, so every build is a new 1.0 (N). Owner's choice 2026-11-28.
sed -i '' -e "s/^\( *MARKETING_VERSION:\).*/\1 \"1.0\"/" -e "s/^\( *CURRENT_PROJECT_VERSION:\).*/\1 \"${CI_BUILD_NUMBER:-1}\"/" project.yml
xcodegen
# Xcode Cloud doesn't resolve packages by itself: it needs the project's Package.resolved, which a generated
# project doesn't have. Ours is committed at apps/Package.resolved (Sparkle and FluidAudio, the packages from the internet).
# Without it the archive stopped at "a resolved file is required … dependencies were added: 'sparkle'".
mkdir -p LocalMuse.xcodeproj/project.xcworkspace/xcshareddata/swiftpm
cp Package.resolved LocalMuse.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
