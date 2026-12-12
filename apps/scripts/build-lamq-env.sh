#!/usr/bin/env bash
# Builds lamq (LookAtMyQuant's MLX runtime, the engine of "Run on this Mac" models whose engine is lamq) as one
# self-contained folder: a standalone CPython (uv's python-build-standalone, relocatable) with lamq at its pinned commit,
# our patches applied, and its dependencies at the versions and SHA-256s in lamq-requirements.txt (wheels only). No
# virtualenv, so nothing in it points outside it. KrewBot runs `<out>/bin/python3 -I <out>/bin/lamq serve ...`
# (server/src/runtime/local/llama-server.ts). The lamq-build workflow runs it, then signs, notarizes and hosts the
# folder (docs/releasing.md, "lamq"); locally, KREWBOT_LAMQ_BIN=<out>/bin/lamq runs a lamq model on it.
#
# Usage: build-lamq-env.sh OUT_DIR, on an Apple silicon Mac with uv. LAMQ_SRC installs lamq from a local clone at
# the pinned commit instead of fetching it (its tree must be clean).
set -euo pipefail
out=${1:?usage: build-lamq-env.sh OUT_DIR}
here=$(cd "$(dirname "$0")" && pwd)

lamq_commit=c7052976b2e339d11df8c60a36a0f61f44385819 # v0.6.2
python_version=3.12.16
# The app's own minimum macOS (apps/project.yml deploymentTarget): the wheels picked run there.
export MACOSX_DEPLOYMENT_TARGET=14.0
[ "$(uname -sm)" = "Darwin arm64" ] || { echo "build-lamq-env.sh runs on an Apple silicon Mac" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
src="$work/lamq"
if [ -n "${LAMQ_SRC:-}" ]; then
  [ -z "$(git -C "$LAMQ_SRC" status --porcelain)" ] || { echo "$LAMQ_SRC has local changes" >&2; exit 1; }
  git clone -q "$LAMQ_SRC" "$src"
  git -C "$src" checkout -q --detach "$lamq_commit"
else
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 https://github.com/ShinMegamiBoson/lookatmyquant.git "$lamq_commit"
  git -C "$src" checkout -q --detach FETCH_HEAD
fi
[ "$(git -C "$src" rev-parse HEAD)" = "$lamq_commit" ] || { echo "lamq isn't at $lamq_commit" >&2; exit 1; }
# Our patches to the pinned commit (see each file's header), exactly as written (no fuzz).
for p in "$here"/patches/lamq-"${lamq_commit:0:7}"-*.patch; do
  patch -s -p1 --fuzz=0 --no-backup-if-mismatch -d "$src" <"$p"
done

# uv checks the standalone CPython it downloads against the SHA-256 its own release pins.
uv python install --quiet "$python_version"
standalone=$(dirname "$(dirname "$(uv python find --managed-python "$python_version")")")
rm -rf "$out"
mkdir -p "$(dirname "$out")"
cp -R "$standalone" "$out"
# Its own copy, writable: uv marks a managed Python externally managed.
rm -f "$out"/lib/python3.12/EXTERNALLY-MANAGED
chmod -R u+w "$out"
py="$out/bin/python3"

# Dependencies (and setuptools, lamq's build backend) as pinned, then lamq itself from the patched tree, with nothing
# else fetched; compiled to bytecode now, as the runtime's folder is read-only to lamq's sandbox.
uv pip install --quiet --python "$py" --python-platform aarch64-apple-darwin --require-hashes --only-binary :all: \
  --compile-bytecode -r "$here/lamq-requirements.txt"
uv pip install --quiet --python "$py" --no-deps --no-build-isolation --no-index --compile-bytecode "$src"
cp "$src/LICENSE" "$out/LICENSE-lamq"
# What only building C extensions needs: headers and static libraries (which can't be signed).
rm -rf "$out/include"
find "$out" -name '*.a' -type f -delete

"$py" -I "$out/bin/lamq" --help >/dev/null
echo "lamq $lamq_commit in $out ($(du -sh "$out" | cut -f1))"
