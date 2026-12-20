#!/bin/sh
# Hosted: the person's storage folder. The assistant's own Tigris bucket, mounted with JuiceFS at
# /data/files/storage, with its plan's quota. The cloud gives the Machine /run/secrets/krewbot_files (endpoint, bucket,
# a key that reaches only that bucket, quota in GiB); without it there is no storage folder. Run as root at boot,
# before the server drops its privileges: the key and the file index stay root's, never the server's or the agent's.
# The index (JuiceFS's metadata) is SQLite on the volume, so the volume's snapshots keep it; the cache is on the
# scratch disk. Every boot re-applies the key and quota (a plan change reboots the Machine). A failure leaves the
# folder unmounted and unwritable (root's, mode 0), so nothing lands on the volume by mistake.
# Encrypted: with `encryptKey` (base64 of an RSA private key's PEM, made per assistant and sealed in the
# cloud), a new folder is formatted with JuiceFS's encryption, so the bucket holds only ciphertext; JuiceFS keeps the
# key in its settings (the index) from then on, and its default hourly copy of the index to the bucket stays on. It can
# only encrypt at format time: a folder formatted without it stays as it is, and a file without it formats unencrypted.
# A cut (a Machine stopped, or its suspend dropped by an update, mid-write) can tear the index's last block: SQLite
# would drop a torn tail itself, but gocryptfs refuses the whole block (an I/O error), so every boot after failed.
# Each boot repairs it first; every original goes to a root-only salvage folder beside the index, never deleted. What
# the boot did reaches the cloud (the server's up report) through $STATUS: a repair, or where the folder stayed off.
#   storage.sh --stop          unmount the folder and write everything to disk (the entrypoint, on shutdown).
#   storage.sh --repair DIR    only repair the index in DIR (the tests).
set -eu
FILE="${KREWBOT_FILES_FILE:-/run/secrets/krewbot_files}"
DIR=/data/files/storage
META_DIR=/data/.storage
META="sqlite3://$META_DIR/meta.db"
# The folder's name in JuiceFS: its objects in the bucket are under it.
NAME=krewbot-storage
KEY_DIR=/run/krewbot-storage
# JuiceFS's own output (format prints its settings with the bucket's access key ID) goes to its root-only log, never to
# stdout or stderr, which reach the Machine's logs.
LOG=/var/log/juicefs.log
STATUS=/run/krewbot/storage.json

# The index's files a cut tore: a torn shm (SQLite's WAL index, rebuilt from the WAL) is set aside; a torn WAL is set
# aside and its blocks up to the torn one written back (dd stops at the first read error; a gocryptfs block is 4 KiB),
# with the shm, which indexes frames no longer there. Prints what it repaired: shm, wal or nothing.
repair() {
  kept="$1/salvage-$(date -u +%Y%m%dT%H%M%SZ)" did=""
  aside() { install -d -o root -g root -m 0700 "$kept" && mv "$1" "$kept/"; }
  if [ -e "$1/meta.db-wal" ] && ! cat "$1/meta.db-wal" >/dev/null 2>&1; then
    aside "$1/meta.db-wal"
    dd if="$kept/meta.db-wal" of="$1/meta.db-wal" bs=4096 2>/dev/null || :
    chmod 0600 "$1/meta.db-wal"
    did=wal
  fi
  if [ -e "$1/meta.db-shm" ] && { [ "$did" = wal ] || ! cat "$1/meta.db-shm" >/dev/null 2>&1; }; then
    aside "$1/meta.db-shm"
    did=${did:-shm}
  fi
  echo "$did"
}

if [ "${1:-}" = --repair ]; then repair "$2"; exit; fi
if [ "${1:-}" = --stop ]; then
  # juicefs umount waits for the folder's writes to reach the bucket and closes the index; sync writes the rest.
  if mountpoint -q "$DIR"; then juicefs umount --flush "$DIR" >>"$LOG" 2>&1 || echo "storage: couldn't unmount" >&2; fi
  sync; exit 0
fi
[ -s "$FILE" ] || exit 0
# --check: only check the file (the tests).
[ "${1:-}" = --check ] || { chown root:root "$FILE" && chmod 0400 "$FILE"; }

# The file is flat JSON the cloud writes; each value is checked before it's used.
val() { sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"?([^\",}]*)\"?.*/\1/p" "$FILE" | head -1; }
endpoint=$(val endpoint); bucket=$(val bucket); key=$(val accessKeyId); secret=$(val secretAccessKey); quota=$(val quotaGb)
case "$endpoint" in https://*) ;; *) echo "storage: bad endpoint" >&2; exit 1 ;; esac
case "$bucket" in "" | *[!a-z0-9-]*) echo "storage: bad bucket" >&2; exit 1 ;; esac
# Tigris's secrets have + (base64): letters, digits and _ - + / = only.
case "$key$secret" in *[!A-Za-z0-9_+/=-]*) echo "storage: bad key" >&2; exit 1 ;; esac
[ -n "$key" ] && [ -n "$secret" ] || { echo "storage: no key" >&2; exit 1; }
case "$quota" in "" | *[!0-9]*) echo "storage: bad quota" >&2; exit 1 ;; esac
enc=$(val encryptKey)
pem=""
if [ -n "$enc" ]; then
  case "$enc" in *[!A-Za-z0-9+/=]*) echo "storage: bad encryption key" >&2; exit 1 ;; esac
  pem=$(printf '%s' "$enc" | base64 -d 2>/dev/null) || { echo "storage: bad encryption key" >&2; exit 1; }
  case "$pem" in "-----BEGIN "*"PRIVATE KEY-----"*) ;; *) echo "storage: bad encryption key" >&2; exit 1 ;; esac
fi
[ "${1:-}" = --check ] && { echo "storage: ok ($bucket, ${quota} GiB${pem:+, encrypted})"; exit 0; }

# What this boot did, for the cloud: a repair (shm, wal, backup) with the folder on, or the step it stayed off at.
step=files repaired=""
report() {
  r=$?
  install -d -m 0755 /run/krewbot
  if [ "$r" != 0 ]; then printf '{"result":"off","step":"%s"}\n' "$step"
  elif [ -n "$repaired" ]; then printf '{"result":"%s"}\n' "$repaired"
  else printf '{"result":"on"}\n'; fi >"$STATUS" && chmod 0444 "$STATUS"
}
trap report EXIT

# juicefs, its output to $LOG only; a failure says which step, nothing of its output.
jfs() {
  (umask 077 && juicefs "$@" >>"$LOG" 2>&1) || { echo "storage: juicefs $1 failed (see $LOG)" >&2; return 1; }
}

# The key, root's only, on the memory-backed /run: --encrypt-rsa-key wants a file.
keyfile() {
  install -d -o root -g root -m 0700 "$KEY_DIR"
  (umask 077 && printf '%s\n' "$pem" >"$KEY_DIR/storage-key.pem") && chmod 0400 "$KEY_DIR/storage-key.pem"
}

# The index is beyond a torn tail (meta.db itself can't be read, or SQLite calls it malformed): it's set aside and the
# newest hourly copy JuiceFS keeps in the bucket is loaded. Files written after that copy stay in the bucket but drop
# out of the index. The copy names no key (JuiceFS writes "removed"): storage-restore.ts puts the folder's back.
restore() {
  step=restore
  kept="$META_DIR/salvage-$(date -u +%Y%m%dT%H%M%SZ)-index" dump="$KEY_DIR/index-copy.json.gz"
  install -d -o root -g root -m 0700 "$kept" "$KEY_DIR" || return 1
  for f in "$META_DIR"/meta.db "$META_DIR"/meta.db-wal "$META_DIR"/meta.db-shm; do
    [ ! -e "$f" ] || mv "$f" "$kept/" || return 1
  done
  ENDPOINT="$endpoint" BUCKET="$bucket" NAME="$NAME" ACCESS_KEY="$key" SECRET_KEY="$secret" \
    bun /opt/krewbot/bin/storage-restore.ts fetch "$dump" >>"$LOG" 2>&1 || { echo "storage: no index copy in the bucket" >&2; return 1; }
  if [ -n "$pem" ]; then
    keyfile || return 1
    jfs load --encrypt-rsa-key "$KEY_DIR/storage-key.pem" "$META" "$dump" || return 1
    bun /opt/krewbot/bin/storage-restore.ts key "$META_DIR/meta.db" "$KEY_DIR/storage-key.pem" >>"$LOG" 2>&1 \
      || { echo "storage: couldn't put the key back in the index copy" >&2; return 1; }
  else
    jfs load "$META" "$dump" || return 1
  fi
  rm -f "$dump"
  repaired=backup
}

# The user folder is the server's (it may not exist yet on a fresh volume); the mount point is root's, mode 0, until mounted.
[ -d /data/files ] || install -d -o krewbot -g krewbot -m 0700 /data/files
[ -d "$DIR" ] || install -d -o root -g root -m 0000 "$DIR"
install -d -o root -g root -m 0700 "$META_DIR"

step=config
if [ ! -e "$META_DIR/meta.db" ]; then
  encrypt=""
  if [ -n "$pem" ]; then
    keyfile
    encrypt="--encrypt-rsa-key $KEY_DIR/storage-key.pem"
  fi
  # Deleted files are gone at once (no trash): space the agent frees counts right away.
  (
    ACCESS_KEY="$key" SECRET_KEY="$secret" && export ACCESS_KEY SECRET_KEY
    # shellcheck disable=SC2086 # $encrypt is empty or two words
    jfs format --storage s3 --bucket "$endpoint/$bucket" --trash-days 0 --capacity "$quota" $encrypt "$META" "$NAME"
  )
else
  repaired=$(repair "$META_DIR")
  # After a restore, the settings' secrets are encrypted again as JuiceFS keeps them.
  config() { jfs config "$META" --access-key "$key" --secret-key "$secret" --capacity "$quota" --yes ${repaired:+--encrypt-secret}; }
  if ! cat "$META_DIR/meta.db" >/dev/null 2>&1; then
    { restore && config; } || exit 1
  elif ! config; then
    # Only an index SQLite can't read is replaced: a failure of another kind (the network) keeps it as it is.
    tail -n 3 "$LOG" | grep -q -E "malformed|disk I/O error|not a database" || exit 1
    { restore && config; } || exit 1
  fi
fi

# No usage reports to JuiceFS's makers.
step=mount
# Buffers scaled to the Machine (JuiceFS took ~430 MB on 8 GB with its default 300 MiB): a twentieth, 64–300 MiB.
mem=$(awk '/^MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
buf=$((mem / 20)); [ "$buf" -lt 64 ] && buf=64; [ "$buf" -gt 300 ] && buf=300
jfs mount -d --no-usage-report --log "$LOG" --cache-dir /var/cache/juicefs --cache-size 2048 \
  --buffer-size "$buf" -o allow_other "$META" "$DIR"
# Shared with the agent as the rest of the user folder (setgid: new files stay in the group).
chown krewbot:lmshare "$DIR" && chmod 2770 "$DIR"
echo "storage: on ($bucket, ${quota} GiB)"
