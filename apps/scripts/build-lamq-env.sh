#!/usr/bin/env bash
# Builds lamq (LookAtMyQuant's MLX runtime, the engine of "Run on this Mac" models whose engine is lamq) as one
# self-contained folder: a standalone CPython (uv's python-build-standalone, relocatable) with lamq at its pinned commit
# and its dependencies installed into it, our patches applied. No virtualenv, so nothing in it points outside it.
# KrewBot runs `<out>/bin/python -I <out>/bin/lamq serve ...` (runtime/local/llama-server.ts).
#
# Usage: build-lamq-env.sh OUT_DIR. LAMQ_SRC overrides where lamq is installed from (a local clone at the pinned
# commit; its tree must be clean).
#
# shortcut: not signed or notarized yet, and not hosted: a build for this Mac's tests. Shipping it is the
# open step: sign every Mach-O inside, notarize, host it on the update server with a pinned SHA-256 like llama-server.
set -euo pipefail
out=${1:?usage: build-lamq-env.sh OUT_DIR}
here=$(cd "$(dirname "$0")" && pwd)

lamq_commit=c7052976b2e339d11df8c60a36a0f61f44385819 # v0.6.2
python_version=3.12.16
src=${LAMQ_SRC:-git+https://github.com/ShinMegamiBoson/lookatmyquant.git@$lamq_commit}
if [ -n "${LAMQ_SRC:-}" ]; then
  [ "$(git -C "$LAMQ_SRC" rev-parse HEAD)" = "$lamq_commit" ] || { echo "$LAMQ_SRC isn't at $lamq_commit" >&2; exit 1; }
  [ -z "$(git -C "$LAMQ_SRC" status --porcelain)" ] || { echo "$LAMQ_SRC has local changes" >&2; exit 1; }
fi

uv python install --quiet "$python_version"
standalone=$(dirname "$(dirname "$(uv python find "$python_version")")")
rm -rf "$out"
mkdir -p "$(dirname "$out")"
cp -R "$standalone" "$out"
# Its own copy, writable: uv marks a managed Python externally managed.
rm -f "$out"/lib/python3.12/EXTERNALLY-MANAGED
chmod -R u+w "$out"
[ -e "$out/bin/python" ] || ln -s python3.12 "$out/bin/python"

uv pip install --quiet --python "$out/bin/python" "$src"

# Our patches to the pinned commit (see each file's header), applied where pip installed it.
site=$("$out/bin/python" -I -c 'import runtime_mlx, os; print(os.path.dirname(runtime_mlx.__file__))')
for p in "$here"/patches/lamq-"${lamq_commit:0:7}"-*.patch; do
  patch -s -p1 -d "$site" <"$p"
done
find "$out" -name __pycache__ -type d -prune -exec rm -rf {} +

"$out/bin/python" -I "$out/bin/lamq" --help >/dev/null
echo "lamq $lamq_commit in $out ($(du -sh "$out" | cut -f1))"
