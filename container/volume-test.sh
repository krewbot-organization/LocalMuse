#!/bin/sh
# Tests volume.sh in Docker with a real FUSE mount (privileged): the data from before moves in with owners, modes,
# hard links and symlinks; nothing plain is left on the volume; the agent can't read the server's files or see the
# volume; a reboot opens it again; a wrong or missing key doesn't start; plain files an older image wrote after a
# rollback are kept apart, never over the encrypted ones. Usage: container/volume-test.sh
# (server/test/unit/volume-script.test.ts checks the move and the refusals without Docker.)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
img=lm-volume-test
vol=lm-volume-test-$$
trap 'docker volume rm -f "$vol" >/dev/null 2>&1 || true' EXIT
docker build -q -t "$img" - >/dev/null <<'DOCKER'
FROM debian:trixie-slim
# gocryptfs as in the image (container/Dockerfile): from backports, 2.6 or later.
RUN echo "deb http://deb.debian.org/debian trixie-backports main" >/etc/apt/sources.list.d/backports.list \
 && apt-get update && apt-get install -y --no-install-recommends rsync fuse3 procps \
 && apt-get install -y --no-install-recommends -t trixie-backports gocryptfs && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 2000 lmshare && useradd -r -m krewbot -G lmshare && useradd -r -M agent -G lmshare
DOCKER
# The daemon keeps its output open, so the steps write to a file, printed at the end.
docker run -i --rm --privileged -v "$vol:/data" -v "$here/volume.sh:/volume.sh:ro" "$img" sh -c 'sh -s >/run/out 2>&1; r=$?; cat /run/out; exit $r' <<'STEPS'
set -u
fail() { echo "FAIL: $*"; exit 1; }
echo k1-test > /run/key; export KREWBOT_KEY_FILE=/run/key
# plain data from before: owners, modes, a hard link, a symlink, a big file, nested dirs
chown krewbot:krewbot /data && chmod 0711 /data
mkdir -p /data/home/.local/bin /data/files/a/b /data/.storage
echo secret-chat > /data/chats.db; chown krewbot:krewbot /data/chats.db; chmod 0600 /data/chats.db
echo tool > /data/home/.local/bin/t; chown -R agent:lmshare /data/home; chmod 0750 /data/home/.local/bin/t
ln /data/chats.db /data/chats-link.db; ln -s chats.db /data/sym
head -c 50000000 /dev/urandom > /data/files/a/b/big; sum0=$(md5sum < /data/files/a/b/big)
sh /volume.sh || fail "first boot"
mountpoint -q /data || fail "not mounted"
[ "$(cat /data/chats.db)" = secret-chat ] || fail content
[ "$(stat -c '%U %a' /data/chats.db)" = "krewbot 600" ] || fail owner-mode
[ "$(stat -c '%U %G %a' /data/home/.local/bin/t)" = "agent lmshare 750" ] || fail agent-owner
[ "$(stat -c %i /data/chats.db)" = "$(stat -c %i /data/chats-link.db)" ] || fail hardlink
[ "$(readlink /data/sym)" = chats.db ] || fail symlink
[ "$(md5sum < /data/files/a/b/big)" = "$sum0" ] || fail big
[ "$(stat -c '%U %a' /data)" = "krewbot 711" ] || fail root-mode
ls -A /run/krewbot-volume/v | tr '\n' ' '; echo
[ -z "$(ls -A /run/krewbot-volume/v | grep -v -x -e .krewbot-volume -e .krewbot-volume.moved -e lost+found)" ] || fail "plain left on volume"
# The server makes every file at the top of /data its own at start: none may be root's (staging, 2026-12-07).
[ -z "$(find /data -maxdepth 1 -type f ! -user krewbot)" ] || fail "a top-level file the server can't chmod: $(find /data -maxdepth 1 -type f ! -user krewbot)"
[ -e /run/krewbot-volume/v/.krewbot-volume.moved ] || fail "no moved mark"
grep -rqs secret-chat /run/krewbot-volume/v && fail "plaintext on volume"
# the agent can't read the krewbot-only file, can't see the volume
su -s /bin/sh agent -c 'cat /data/chats.db' 2>/dev/null && fail "agent read krewbot file"
su -s /bin/sh agent -c 'ls /run/krewbot-volume/v' 2>/dev/null && fail "agent sees volume"
su -s /bin/sh krewbot -c 'echo new > /data/new.txt' || fail "krewbot write"
[ "$(stat -c %U /data/new.txt)" = krewbot ] || fail "new file owner"
echo "PASS first boot"
# reboot: unmount, then a plain file appears (cut-short migration), boot again
umount /data; mount --bind /run/krewbot-volume/v /data; umount /run/krewbot-volume/v
echo late > /data/late.txt
sh /volume.sh || fail "second boot"
[ "$(cat /data/.krewbot-plain-*/late.txt)" = late ] && [ "$(cat /data/new.txt)" = new ] || fail "second boot content"
echo "PASS reboot + resume"
# wrong key
umount /data; mount --bind /run/krewbot-volume/v /data; umount /run/krewbot-volume/v
echo other > /run/bad; KREWBOT_KEY_FILE=/run/bad sh /volume.sh 2>&1 && fail "wrong key started"
mountpoint -q /run/krewbot-volume/v && { umount /data 2>/dev/null; mount --bind /run/krewbot-volume/v /data; umount /run/krewbot-volume/v; }
KREWBOT_KEY_FILE=/nonexistent sh /volume.sh 2>&1 && fail "no key started"
echo "PASS refusals"

# rollback: an older image wrote plain files (one with an existing name) on the volume
mount | grep -q " /data type fuse" && { umount /data; mount --bind /run/krewbot-volume/v /data; umount /run/krewbot-volume/v; }
echo fresh > /data/chats.db.tmp; mv /data/chats.db.tmp /data/chats.db 2>/dev/null; echo fresh > /data/chats.db
sleep 1; sh /volume.sh || fail "boot after rollback"
[ "$(cat /data/chats.db)" = secret-chat ] || fail "rollback overwrote encrypted data"
sleep 1; [ "$(cat $(ls -d /data/.krewbot-plain-* | tail -1)/chats.db)" = fresh ] || fail "rollback files not kept"
[ -z "$(ls -A /run/krewbot-volume/v | grep -v -x -e .krewbot-volume -e .krewbot-volume.moved -e lost+found)" ] || fail "plain left after rollback"
echo "PASS rollback kept apart"
echo "volume-test: all passed"
STEPS
