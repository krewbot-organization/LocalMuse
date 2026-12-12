#!/usr/bin/env bash
# Packs a LookAtMyQuant model folder (as Hugging Face serves it) into the tars "Run on this Mac" downloads for a model
# whose engine is lamq, and prints the model list entry's file fields. Two tars: `<id>.tar`, everything lamq loads into
# memory, and `<id>-table.tar`, Qwen4's n-gram table (ple_ngram.bin), which lamq streams from the SSD: that part is
# marked "gpu": false, so the fit check leaves it out. A model without the table gets one tar.
#
# Usage: pack-lamq-model.sh MODEL_DIR OUT_DIR ID. The tars are plain (uncompressed: the weights don't compress) and
# reproducible (sorted names, fixed owner, mode and time), so the same folder gives the same SHA-256. Hidden files and
# folders (.gitattributes, the .cache/ a Hugging Face download leaves) stay out.
set -euo pipefail
src=${1:?usage: pack-lamq-model.sh MODEL_DIR OUT_DIR ID}
out=${2:?usage: pack-lamq-model.sh MODEL_DIR OUT_DIR ID}
id=${3:?usage: pack-lamq-model.sh MODEL_DIR OUT_DIR ID}
[[ "$id" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || { echo "id: lowercase letters, digits, . _ -" >&2; exit 1; }
[ -f "$src/config.json" ] || { echo "$src has no config.json: not a model folder" >&2; exit 1; }
mkdir -p "$out"

table=ple_ngram.bin
pack() { # pack TAR FILE...: a tar of these files, followed through Hugging Face's cache links, owner root and time 0
  local tar=$1
  shift
  python3 -I - "$src" "$out/$tar.part" "$@" <<'PY'
import sys, tarfile
src, dst, *names = sys.argv[1:]
def fixed(t):
    t.uid = t.gid = 0
    t.uname = t.gname = "root"
    t.mtime = 0
    t.mode = 0o644
    return t
with tarfile.open(dst, "w", format=tarfile.PAX_FORMAT, dereference=True) as tf:
    for n in sorted(names):
        tf.add(f"{src}/{n}", arcname=n, recursive=False, filter=fixed)
PY
  mv "$out/$tar.part" "$out/$tar"
}
core=()
while IFS= read -r f; do [ "$f" = "$table" ] || core+=("$f"); done < <(cd "$src" && find -L . -name '.*' ! -name . -prune -o -type f -print | sed 's|^\./||' | LC_ALL=C sort)
pack "$id.tar" "${core[@]}"
[ -e "$src/$table" ] && pack "$id-table.tar" "$table"

entry() { python3 -I -c 'import hashlib, os, sys; p = sys.argv[1]; h = hashlib.sha256()
with open(p, "rb") as f:
    for b in iter(lambda: f.read(1 << 20), b""): h.update(b)
print(f"\"file\": \"{os.path.basename(p)}\", \"sha256\": \"{h.hexdigest()}\", \"sizeBytes\": {os.path.getsize(p)}")' "$out/$1"; }
echo "{ \"id\": \"$id\", \"engine\": \"lamq\", $(entry "$id.tar"),"
[ -e "$out/$id-table.tar" ] && echo "  \"parts\": [{ $(entry "$id-table.tar"), \"gpu\": false }] }" || echo "}"
