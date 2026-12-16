#!/bin/bash
# Build the standalone text-only runtime in a fresh directory, before signing.
set -euo pipefail
out=${1:?usage: build-omlx-env.sh OUT_DIR MACOS_MAJOR}
case ${2:-} in 15|26) export MACOSX_DEPLOYMENT_TARGET="$2.0" ;; *) exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
[[ $(uname -sm) == 'Darwin arm64' ]]
mkdir "$out"
out=$(cd "$out" && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
uv python install 3.12.16
python=$(uv python find --managed-python 3.12.16)
cp -R "$(dirname "$(dirname "$python")")/." "$out/"
chmod -R u+w "$out"
rm -f "$out/lib/python3.12/EXTERNALLY-MANAGED"
export UV_LINK_MODE=copy UV_NO_CONFIG=1
uv venv --python "$python" "$tmp/build"
uv pip install --python "$tmp/build/bin/python" --require-hashes --only-binary :all: -r "$here/omlx-build-requirements.txt"
py="$out/bin/python3"
uv pip install --python "$py" --no-deps --require-hashes --only-binary :all: -r "$here/omlx-requirements.txt" -r "$here/omlx-macos$2.txt"
# oMLX pins these source dependencies. Build in an isolated tool environment.
mkdir "$tmp/wheels"
while read -r repo commit; do
  src="$tmp/${repo##*/}"
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "https://github.com/$repo.git" "$commit"
  git -C "$src" checkout -q --detach FETCH_HEAD
  test "$(git -C "$src" rev-parse HEAD)" = "$commit"
  if [[ "$repo" == ml-explore/mlx-lm ]]; then
    export SETUPTOOLS_SCM_PRETEND_VERSION_FOR_MLX_LM=0.32.3.dev8+g0d4d3d04f
  fi
  uv build --wheel --python "$tmp/build/bin/python" --no-build-isolation --no-index --out-dir "$tmp/wheels" "$src"
done <<'SOURCES'
Neywa-Labs/mlx-audio 1157775c1999654b1ebde41ed03d88108e23f88b
ml-explore/mlx-lm 0d4d3d04f8ab7ce4a51e7209e8615755a48ba94d
Neywa-Labs/mlx-vlm 36494b42c7676081aa3c14878b3175b90c2fedf4
SOURCES
uv pip install --python "$py" --no-deps --no-index "$tmp"/wheels/*.whl
rm -rf "$out/include"
# xgrammar ships a dSYM. Its DWARF data has no embedded signature slot and
# its extended-attribute signature would be lost in the distribution tar.
find "$out" -type d -name '*.dSYM' -prune -exec rm -rf {} +
find "$out" -type f -name '*.a' -delete
# Remove the build host's paths before signing the relocated Python and Pillow.
install_name_tool -id @rpath/libpython3.12.dylib "$out/lib/libpython3.12.dylib"
for lib in "$out"/lib/python3.12/site-packages/PIL/.dylibs/libjpeg.*.dylib; do
  install_name_tool -delete_rpath /Users/runner/work/Pillow/Pillow/build/deps/darwin/lib "$lib"
  codesign --force --sign - "$lib"
done
codesign --force --sign - "$out/lib/libpython3.12.dylib"
for lib in "$out"/lib/python3.12/site-packages/scipy/linalg/_fblas.*.so; do
  gcc=/opt/homebrew/Cellar/gcc@13/13.4.0/lib/gcc/13
  install_name_tool -delete_rpath "$gcc/gcc/aarch64-apple-darwin23/13" -delete_rpath "$gcc/gcc" -delete_rpath "$gcc" "$lib"
  codesign --force --sign - "$lib"
done
# The supervisor invokes bin/omlx explicitly with isolated Python.
sed -i '' '1s|^#!.*|#!/usr/bin/env python3|' "$out/bin/omlx"
"$here/bundle-omlx-engine.sh" "$out"
# The read-only sandbox runs Python with -B. Compile once before signing so
# every engine restart can reuse the bytecode without writing to the runtime.
"$py" -I -B -m compileall -q -j 4 -s "$out" -p /omlx "$out/lib/python3.12/site-packages"
