#!/bin/sh
# Hosted: the whole data volume is encrypted with the assistant's key. Fly mounts the volume at
# /data; this moves it aside to a root-only place and mounts a gocryptfs folder kept on it over /data, unlocked with
# the key the cloud delivers (/run/secrets/krewbot_key, sealed in the cloud, so a rebuilt Machine or a restored snapshot
# opens it). The volume and its snapshots then hold only ciphertext. Run as root at boot, before anything touches /data.
# Data from before (a plain volume) is moved in on the first boot, one file at a time, each plain copy removed once its
# encrypted copy is in place: it needs little spare room, and a boot cut short carries on where it stopped.
# Every failure stops the boot: the assistant never starts on plain data.
#   volume.sh --migrate FROM TO   only move FROM's contents into TO (the tests).
set -eu
KEY="${KREWBOT_KEY_FILE:-/run/secrets/krewbot_key}"
DATA=/data
VOL=/run/krewbot-volume/v
NAME=.krewbot-volume

# FROM's contents (all but the encrypted folder, its notes and lost+found) into TO, keeping owners, modes, times and hard links.
# rsync writes each file in place and removes its source once the copy matches, so a cut leaves a short copy that the
# next run sees as different and copies again; the source is gone only when its copy is whole.
migrate() {
  [ -n "$(find "$1" -mindepth 1 -maxdepth 1 ! -name "$NAME*" ! -name lost+found -print -quit)" ] || return 0
  echo "volume: encrypting the data from before"
  rsync -aH --inplace --remove-source-files --exclude "/$NAME*" --exclude /lost+found "$1/" "$2/" \
    || { echo "volume: encrypting the data from before failed: not starting" >&2; return 1; }
  find "$1" -mindepth 1 -depth -type d -empty ! -name "$NAME" ! -name lost+found ! -path "$1/$NAME/*" -delete
  [ -z "$(find "$1" -mindepth 1 -maxdepth 1 ! -name "$NAME*" ! -name lost+found -print -quit)" ] \
    || { echo "volume: plain data left after encrypting: not starting" >&2; return 1; }
}

if [ "${1:-}" = --migrate ]; then migrate "$2" "$3"; exit; fi

[ -s "$KEY" ] || { echo "volume: no key: not starting" >&2; exit 1; }
mountpoint -q "$DATA" || { echo "volume: /data isn't a volume: not starting" >&2; exit 1; }
# Already mounted (the entrypoint run again): nothing to do.
if mountpoint -q "$VOL"; then exit 0; fi

# The volume itself, seen only by root: the parent is root's, mode 0700.
install -d -o root -g root -m 0700 /run/krewbot-volume
install -d -o root -g root -m 0700 "$VOL"
mount --bind "$DATA" "$VOL"
umount "$DATA" 2>/dev/null || umount -l "$DATA"

if [ ! -e "$VOL/$NAME/gocryptfs.conf" ]; then
  # A folder without its settings (and so without its master key) is never replaced: it may be someone's data.
  if [ -n "$(find "$VOL/$NAME" -mindepth 1 -print -quit 2>/dev/null)" ]; then
    echo "volume: encrypted folder without its settings: not starting" >&2; exit 1
  fi
  install -d -o root -g root -m 0700 "$VOL/$NAME"
  gocryptfs -init -q -passfile "$KEY" "$VOL/$NAME" >/dev/null
fi
# allow_other: the server and the agent use it; default_permissions: the kernel checks their modes as on a disk.
gocryptfs -q -nosyslog -allow_other -ko default_permissions -passfile "$KEY" "$VOL/$NAME" "$DATA" \
  || { echo "volume: can't open the encrypted data (wrong key?): not starting" >&2; exit 1; }
# Out of memory, the kernel kills something else: without it every file is gone until a reboot.
for p in $(pgrep -x gocryptfs); do echo -1000 >"/proc/$p/oom_score_adj"; done
# Once the data from before is in, plain files on the volume can only come from an older image started on it (a
# rollback): they never overwrite the encrypted ones, they go to a folder of their own (the same one if a boot is cut).
# The mark is on the volume beside the folder, never in /data: the server makes every file at its top its own (0600).
DONE="$VOL/$NAME.moved"
if [ -e "$DONE" ]; then
  [ -s "$VOL/$NAME.pending" ] || echo ".krewbot-plain-$(date -u +%Y%m%d%H%M%S)" >"$VOL/$NAME.pending"
  to="$DATA/$(cat "$VOL/$NAME.pending")"
  install -d -o krewbot -g krewbot -m 0700 "$to"
  migrate "$VOL" "$to"
  rm -f "$VOL/$NAME.pending"
  rmdir "$to" 2>/dev/null || echo "volume: plain files from an older image kept in $to"
else
  migrate "$VOL" "$DATA"
  touch "$DONE"
fi
echo "volume: encrypted"
