#!/usr/bin/env bash
# Builds the server pieces the Mac app ships in KrewBot.app/Contents/Resources/server, each one universal
# (Apple silicon and Intel) unless KREWBOT_ARCHS says otherwise, so one app runs on every Mac whichever Mac built it:
#   krewbot-server     the Bun server compiled to one binary
#   *.node             its native addons (node-datachannel, resvg), loaded from here and signed with the app's team
#   claude               the Claude Code binary from the Agent SDK's platform packages
#   opencode             the OpenCode binary from the @opencode/cli platform packages
#   krewbot-tailscale  the tsnet helper
#   krewbot-disclaim   starts the agent's processes without KrewBot.app's macOS permissions
#   llama/             llama.cpp's llama-server (one static binary) and its licence, arm64 only ("Run on this Mac")
#   ds4/               DwarfStar's ds4-server, its Metal shaders and licences, arm64 only (big models on big Macs)
# Usage: bundle-server.sh <output dir>
# KREWBOT_ARCHS="arm64" or "x64" builds one chip only (quick local builds); the default is both.
set -euo pipefail
out="${1:?usage: bundle-server.sh <output dir>}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
# Xcode build phases don't get your shell's PATH: fall back to bun's default install folder.
bun="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
read -r -a archs <<<"${KREWBOT_ARCHS:-arm64 x64}"
# One binary from each arch's slice (lipo copies slices as they are; one slice is just that binary).
join() { local name="$1"; shift; lipo -create "$@" -output "$out/$name"; }

# Downloaded platform packages (tens of MB each) stay here between builds; KREWBOT_BUILD_CACHE moves it.
cache="${KREWBOT_BUILD_CACHE:-$HOME/Library/Caches/KrewBot-build}/npm"
mkdir -p "$cache"
matches() { [ "$(openssl dgst -sha512 -binary "$1" | base64 | tr -d '\n')" = "$2" ]; }

cd "$repo/server"
"$bun" install --frozen-lockfile >/dev/null
# A platform package as the lockfile pins it: `bun install` only fetches this Mac's, so both come from the
# registry, each checked against the lockfile's sha512 before use. Prints the unpacked package folder.
package() {
  local name="$1" line version integrity tarball
  line="$(grep -m1 "^    \"$name\": \[\"$name@" bun.lock)" || { echo "$name isn't in bun.lock" >&2; return 1; }
  version="$(sed -E "s|.*\"$name@([^\"]+)\".*|\1|" <<<"$line")"
  integrity="$(sed -E 's/.*"sha512-([^"]+)".*/\1/' <<<"$line")"
  # Kept between builds under the exact version, and checked against the lockfile's sha512 every time it's
  # used: a changed version is a different file, and a cached one that doesn't match is fetched again.
  tarball="$cache/${name//\//_}-$version.tgz"
  if [ ! -f "$tarball" ] || ! matches "$tarball" "$integrity"; then
    curl -fsSL --retry 3 "https://registry.npmjs.org/$name/-/${name##*/}-$version.tgz" -o "$tarball.part"
    matches "$tarball.part" "$integrity" || { rm -f "$tarball.part"; echo "$name@$version doesn't match bun.lock's sha512" >&2; return 1; }
    mv "$tarball.part" "$tarball"
  fi
  echo "$tarball" >>"$work/used"
  mkdir -p "$work/${name//\//_}"
  tar -xzf "$tarball" -C "$work/${name//\//_}"
  echo "$work/${name//\//_}/package"
}

# The server loads its native addons from next to it (compile.ts), never an embedded copy Bun writes to TMPDIR
# (audit #28): node-datachannel's, and resvg's (app logos), from their platform packages. sign-server.sh signs
# them with the app's team, so the server runs with library validation on.
slices=() addons=() resvgs=()
for arch in "${archs[@]}"; do
  addons+=("$(package "@node-datachannel/darwin-$arch")/node_datachannel.node")
  resvgs+=("$(package "@resvg/resvg-js-darwin-$arch")/resvgjs.darwin-$arch.node")
  KREWBOT_VERSION="${MARKETING_VERSION:-}" "$bun" scripts/compile.ts "$work/krewbot-server-$arch" "bun-darwin-$arch" >/dev/null
  slices+=("$work/krewbot-server-$arch")
done
join krewbot-server "${slices[@]}"
join node_datachannel.node "${addons[@]}"
join resvgjs.node "${resvgs[@]}"

# Each slice keeps its maker's own Developer ID signature.
claude=() opencode=() tailscale=()
for arch in "${archs[@]}"; do
  claude+=("$(package "@anthropic-ai/claude-agent-sdk-darwin-$arch")/claude")
  opencode+=("$(package "@opencode/cli-darwin-$arch")/bin/opencode")
  GOARCH="${arch/x64/amd64}" "$repo/tailscale-helper/build.sh" "$work/krewbot-tailscale-$arch" >/dev/null
  tailscale+=("$work/krewbot-tailscale-$arch")
done
# krewbot-disclaim: the engines and the commands allowed outside the sandbox start through it, so they don't inherit
# KrewBot.app's macOS permissions (apps/Mac/Helpers/krewbot-disclaim.c).
clang_archs=()
for arch in "${archs[@]}"; do clang_archs+=(-arch "${arch/x64/x86_64}"); done
xcrun clang -O2 -mmacosx-version-min=14.0 "${clang_archs[@]}" -o "$out/krewbot-disclaim" "$repo/apps/Mac/Helpers/krewbot-disclaim.c"

join claude "${claude[@]}"
join opencode "${opencode[@]}"
join krewbot-tailscale "${tailscale[@]}"

# "Run on this Mac": llama.cpp's llama-server (Apple Silicon only: Intel Macs report the feature unavailable), checked
# against its pinned SHA-256. Not llama.cpp's official release for now: that one can't run Inkling 2 Mini's attention on
# the GPU until upstream merges llama.cpp PR #32808, so the llama-build workflow builds release b13132 with that change
# (apps/scripts/patches/llama-b13132-inkling.patch) once, as one static binary, and hosts it on the update server.
# Rebuilding: dispatch the workflow and pin the URL and SHA-256 it prints. Once a llama.cpp release includes #32808,
# drop the patch and the workflow and take the official release again (docs/releasing.md, "llama-server").
llama_build=b13132-inkling-cd6816dba
llama_url="https://krewbot-updates.threenineosevenllc.workers.dev/llama/$llama_build/llama-server-macos-arm64.tar.gz"
llama_sha256=43bec9e0b48f5c01a141e6c938e15b74feed3865d9b9f2ca5ada544e2eca7bfe
if [[ " ${archs[*]} " == *" arm64 "* ]]; then
  tarball="$cache/llama-$llama_build-macos-arm64.tgz"
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
  if [ ! -f "$tarball" ] || [ "$(sum "$tarball")" != "$llama_sha256" ]; then
    curl -fsSL --retry 3 "$llama_url" -o "$tarball.part"
    [ "$(sum "$tarball.part")" = "$llama_sha256" ] || { rm -f "$tarball.part"; echo "llama-server $llama_build doesn't match its pinned SHA-256" >&2; exit 1; }
    mv "$tarball.part" "$tarball"
  fi
  echo "$tarball" >>"$work/used"
  mkdir -p "$work/llama"
  tar -xzf "$tarball" -C "$work/llama"
  rm -rf "$out/llama"
  mkdir -p "$out/llama"
  for f in llama-server LICENSE; do cp -L "$work/llama/llama/$f" "$out/llama/$f"; done
  chmod +x "$out/llama/llama-server"
fi

# "Run on this Mac"'s second engine: DwarfStar's ds4-server (github.com/antirez/ds4), for the models whose list entry
# says "engine": "ds4". The ds4-build workflow builds it once at a pinned commit and hosts it on the update server;
# dispatch it and pin the ds4_build and ds4_sha256 it prints (docs/releasing.md, "ds4-server").
# shortcut: empty until the workflow first runs, so nothing is bundled yet (a ds4 model then says the runtime isn't in
# this build); pin it before a list names a ds4 model.
ds4_build=68112aaa8-0db90a626
ds4_sha256=a58ab910df178e7cc3c26bb57de2c36cded18d181798ac1cec5167110b8e03b8
if [ -n "$ds4_build" ] && [[ " ${archs[*]} " == *" arm64 "* ]]; then
  tarball="$cache/ds4-$ds4_build-macos-arm64.tgz"
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
  if [ ! -f "$tarball" ] || [ "$(sum "$tarball")" != "$ds4_sha256" ]; then
    curl -fsSL --retry 3 "https://krewbot-updates.threenineosevenllc.workers.dev/ds4/$ds4_build/ds4-server-macos-arm64.tar.gz" -o "$tarball.part"
    [ "$(sum "$tarball.part")" = "$ds4_sha256" ] || { rm -f "$tarball.part"; echo "ds4-server $ds4_build doesn't match its pinned SHA-256" >&2; exit 1; }
    mv "$tarball.part" "$tarball"
  fi
  echo "$tarball" >>"$work/used"
  mkdir -p "$work/ds4"
  tar -xzf "$tarball" -C "$work/ds4"
  rm -rf "$out/ds4"
  cp -R "$work/ds4/ds4" "$out/ds4"
  chmod +x "$out/ds4/ds4-server"
fi

# Only what this build used stays cached: an older version left behind by a lockfile change goes.
for f in "$cache"/*.tgz; do grep -qxF "$f" "$work/used" || rm -f "$f"; done

chmod +x "$out"/*
for bin in "$out"/* "$out"/llama/llama-server "$out"/ds4/ds4-server; do if [ -f "$bin" ]; then echo "$(basename "$bin"): $(lipo -archs "$bin")"; fi; done
echo "bundled server into $out"
