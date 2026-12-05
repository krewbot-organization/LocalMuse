#!/bin/bash
# Builds LibDataChannel.xcframework (macOS arm64+x86_64, iOS device, iOS simulator) for LocalMuseCore's relay
# client: libdatachannel (the same WebRTC library the server uses through node-datachannel) with data channels
# and media (the cloud browser's live video track; libSRTP on mbedTLS too), no WebSocket (NO_WEBSOCKET), on mbedTLS, both built from pinned source tags checked against their commits
# (a tag can be moved; the commit pins the submodules too). No binary is committed: the
# output goes to a cache keyed by the versions, and apps/LocalMuseCore/Frameworks/LibDataChannel.xcframework is
# a copy of it (git-ignored). The release job builds it fresh: it restores no cache.
#
#   apps/scripts/build-libdatachannel.sh            # build if the cache doesn't have this version, then copy
#   FORCE=1 apps/scripts/build-libdatachannel.sh    # rebuild
#
# Needs cmake and ninja (e.g. `uv tool install cmake ninja`) and Xcode.
set -euo pipefail

# Keep LDC_VERSION on the libdatachannel that node-datachannel bundles (server/node_modules/node-datachannel/
# CMakeLists.txt), so both ends run the same WebRTC stack.
LDC_VERSION=v0.24.6
LDC_COMMIT=6b1e2e620f1e37f0eafeee702eaea0043cb305fd
MBEDTLS_VERSION=mbedtls-3.6.7
MBEDTLS_COMMIT=068ff080b369adfac81509f9b57b2afabaf82dc5
MACOS_MIN=14.0
IOS_MIN=17.0

here=$(cd "$(dirname "$0")" && pwd)
dest="$here/../LocalMuseCore/Frameworks/LibDataChannel.xcframework"
cache=${LDC_CACHE:-$HOME/Library/Caches/krewbot/libdatachannel-$LDC_VERSION-$MBEDTLS_VERSION-media}
export PATH="$HOME/.local/bin:$PATH"

if [ -d "$cache/LibDataChannel.xcframework" ] && [ -z "${FORCE:-}" ]; then
  echo "libdatachannel: cached ($cache)"
else
  rm -rf "$cache"
  mkdir -p "$cache/src"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$LDC_VERSION" --recurse-submodules --shallow-submodules \
    https://github.com/paullouisageneau/libdatachannel.git "$cache/src/libdatachannel"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$MBEDTLS_VERSION" --recurse-submodules --shallow-submodules \
    https://github.com/Mbed-TLS/mbedtls.git "$cache/src/mbedtls"
  for pin in "libdatachannel $LDC_COMMIT" "mbedtls $MBEDTLS_COMMIT"; do
    # shellcheck disable=SC2086
    set -- $pin
    got=$(git -C "$cache/src/$1" rev-parse HEAD)
    [ "$got" = "$2" ] || { echo "$1: the tag is at $got, not the pinned $2" >&2; rm -rf "$cache"; exit 1; }
  done
  # What libdatachannel needs from mbedTLS (as Homebrew's mbedtls@3, which its CI builds against): DTLS-SRTP
  # (its DTLS code uses the API even without media) and thread safety (it runs mbedTLS on several threads).
  for opt in MBEDTLS_SSL_DTLS_SRTP MBEDTLS_THREADING_C MBEDTLS_THREADING_PTHREAD; do
    python3 "$cache/src/mbedtls/scripts/config.py" -f "$cache/src/mbedtls/include/mbedtls/mbedtls_config.h" set "$opt"
  done

  # One platform: mbedTLS, then libdatachannel against it, then one static library with everything in it.
  build() {
    local name=$1 system=$2 sysroot=$3 archs=$4 min=$5
    local b="$cache/build/$name" p="$cache/prefix/$name"
    local common=(-G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_SYSTEM_NAME="$system" -DCMAKE_OSX_SYSROOT="$sysroot"
      -DCMAKE_OSX_ARCHITECTURES="$archs" -DCMAKE_OSX_DEPLOYMENT_TARGET="$min" -DCMAKE_INSTALL_PREFIX="$p"
      -DCMAKE_PREFIX_PATH="$p" -DCMAKE_FIND_ROOT_PATH="$p" -DCMAKE_POLICY_VERSION_MINIMUM=3.5)
    cmake -S "$cache/src/mbedtls" -B "$b/mbedtls" "${common[@]}" -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF \
      -DUSE_SHARED_MBEDTLS_LIBRARY=OFF -DUSE_STATIC_MBEDTLS_LIBRARY=ON >/dev/null
    cmake --build "$b/mbedtls" --target install >/dev/null
    cmake -S "$cache/src/libdatachannel" -B "$b/ldc" "${common[@]}" -DUSE_MBEDTLS=ON -DNO_MEDIA=OFF -DNO_WEBSOCKET=ON \
      -DNO_EXAMPLES=ON -DNO_TESTS=ON -DBUILD_SHARED_LIBS=OFF -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH >/dev/null
    cmake --build "$b/ldc" --target datachannel-static | grep -E "error|FAILED" || true
    [ -n "$(find "$b/ldc" -name libdatachannel-static.a)" ] || { echo "libdatachannel: $name build failed" >&2; exit 1; }
    local libs
    libs=$(find "$b/ldc" -name 'libdatachannel-static.a' -o -name 'libjuice-static.a' -o -name 'libusrsctp.a' -o -name 'libsrtp2.a' | sort)
    mkdir -p "$cache/lib/$name"
    # shellcheck disable=SC2086
    libtool -static -no_warning_for_no_symbols -o "$cache/lib/$name/libLibDataChannel.a" $libs \
      "$p/lib/libmbedtls.a" "$p/lib/libmbedx509.a" "$p/lib/libmbedcrypto.a"
    echo "libdatachannel: built $name"
  }
  build macos Darwin macosx "arm64;x86_64" "$MACOS_MIN"
  build ios iOS iphoneos arm64 "$IOS_MIN"
  build ios-sim iOS iphonesimulator "arm64;x86_64" "$IOS_MIN"

  # The C API only (rtc/rtc.h is all the Swift wrapper uses), as a Clang module.
  mkdir -p "$cache/include/rtc"
  cp "$cache/src/libdatachannel/include/rtc/rtc.h" "$cache/src/libdatachannel/include/rtc/version.h" "$cache/include/rtc/"
  cat >"$cache/include/module.modulemap" <<'EOF'
module LibDataChannel {
  header "rtc/rtc.h"
  link "c++"
  export *
}
EOF
  args=()
  for name in macos ios ios-sim; do args+=(-library "$cache/lib/$name/libLibDataChannel.a" -headers "$cache/include"); done
  xcodebuild -create-xcframework "${args[@]}" -output "$cache/LibDataChannel.xcframework" >/dev/null
  rm -rf "$cache/build" "$cache/src"
fi

rm -rf "$dest"
mkdir -p "$(dirname "$dest")"
cp -R "$cache/LibDataChannel.xcframework" "$dest"
du -sh "$dest" | awk '{print "libdatachannel: " $1 " at " $2}'
