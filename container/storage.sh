#!/bin/sh
# Hosted: the person's storage folder (cloud D227, D230). The assistant's own Tigris bucket, mounted with JuiceFS at
# /data/files/storage, with its plan's quota. The cloud gives the Machine /run/secrets/krewbot_files (endpoint, bucket,
# a key that reaches only that bucket, quota in GiB); without it there is no storage folder. Run as root at boot,
# before the server drops its privileges: the key and the file index stay root's, never the server's or the agent's.
# The index (JuiceFS's metadata) is SQLite on the volume, so the volume's snapshots keep it; the cache is on the
# scratch disk. Every boot re-applies the key and quota (a plan change reboots the Machine). A failure leaves the
# folder unmounted and unwritable (root's, mode 0), so nothing lands on the volume by mistake.
# Encrypted (cloud D234): with `encryptKey` (base64 of an RSA private key's PEM, made per assistant and sealed in the
# cloud), a new folder is formatted with JuiceFS's encryption, so the bucket holds only ciphertext; JuiceFS keeps the
# key in its settings (the index) from then on, and its default hourly copy of the index to the bucket stays on. It can
# only encrypt at format time: a folder formatted without it stays as it is, and a file without it formats unencrypted.
set -eu
FILE="${KREWBOT_FILES_FILE:-/run/secrets/krewbot_files}"
DIR=/data/files/storage
META_DIR=/data/.storage
META="sqlite3://$META_DIR/meta.db"
KEY_DIR=/run/krewbot-storage
# JuiceFS's own output (format prints its settings with the bucket's access key ID) goes to its root-only log, never to
# stdout or stderr, which reach the Machine's logs (privacy, P1–P14).
LOG=/var/log/juicefs.log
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

# juicefs, its output to $LOG only; a failure says which step, nothing of its output.
jfs() {
  (umask 077 && juicefs "$@" >>"$LOG" 2>&1) || { echo "storage: juicefs $1 failed (see $LOG)" >&2; return 1; }
}

# The user folder is the server's (it may not exist yet on a fresh volume); the mount point is root's, mode 0, until mounted.
[ -d /data/files ] || install -d -o krewbot -g krewbot -m 0700 /data/files
[ -d "$DIR" ] || install -d -o root -g root -m 0000 "$DIR"
install -d -o root -g root -m 0700 "$META_DIR"

if [ ! -e "$META_DIR/meta.db" ]; then
  encrypt=""
  if [ -n "$pem" ]; then
    # Root's only, on the memory-backed /run.
    install -d -o root -g root -m 0700 "$KEY_DIR"
    (umask 077 && printf '%s\n' "$pem" >"$KEY_DIR/storage-key.pem") && chmod 0400 "$KEY_DIR/storage-key.pem"
    encrypt="--encrypt-rsa-key $KEY_DIR/storage-key.pem"
  fi
  # Deleted files are gone at once (no trash): space the agent frees counts right away.
  (
    ACCESS_KEY="$key" SECRET_KEY="$secret" && export ACCESS_KEY SECRET_KEY
    # shellcheck disable=SC2086 # $encrypt is empty or two words
    jfs format --storage s3 --bucket "$endpoint/$bucket" --trash-days 0 --capacity "$quota" $encrypt "$META" krewbot-storage
  )
else
  jfs config "$META" --access-key "$key" --secret-key "$secret" --capacity "$quota" --yes
fi

# No usage reports to JuiceFS's makers (privacy, P1–P14).
# Buffers scaled to the Machine (JuiceFS took ~430 MB on 8 GB with its default 300 MiB): a twentieth, 64–300 MiB.
mem=$(awk '/^MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
buf=$((mem / 20)); [ "$buf" -lt 64 ] && buf=64; [ "$buf" -gt 300 ] && buf=300
jfs mount -d --no-usage-report --log "$LOG" --cache-dir /var/cache/juicefs --cache-size 2048 \
  --buffer-size "$buf" -o allow_other "$META" "$DIR"
# Shared with the agent as the rest of the user folder (setgid: new files stay in the group).
chown krewbot:lmshare "$DIR" && chmod 2770 "$DIR"
echo "storage: on ($bucket, ${quota} GiB)"
