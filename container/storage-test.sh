#!/bin/sh
# Tests storage.sh's repair of a torn index in Docker, for real: the volume encrypted by volume.sh (gocryptfs), the
# folder mounted by JuiceFS on an S3 bucket (SeaweedFS's, over TLS like Tigris), encrypted with the folder's key. Each round
# cuts the folder as a dropped suspend does (JuiceFS killed, nothing unmounted) and tears one of the index's files in
# its ciphertext, so gocryptfs refuses it as it did on production: a torn shm and a torn WAL are repaired in place, a
# torn meta.db is replaced by JuiceFS's hourly copy in the bucket (the folder's key put back), every original kept, and
# the folder's file reads back each time. --stop unmounts. Takes ~8 minutes: JuiceFS's first copy comes ~6 minutes
# after the mount. Usage: container/storage-test.sh
# (server/test/unit/storage-script.test.ts checks the file, the status and the entrypoint's stop without Docker.)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
img=lm-storage-test
run=lm-storage-test-$$
certs=$(mktemp -d)
trap 'docker rm -f "$run-s3" >/dev/null 2>&1; docker network rm "$run" >/dev/null 2>&1; docker volume rm -f "$run" >/dev/null 2>&1; rm -rf "$certs"' EXIT
docker build -q -t "$img" - >/dev/null <<'DOCKER'
FROM oven/bun:1.4.5
# gocryptfs as in the image (container/Dockerfile): from backports, 2.6 or later.
RUN . /etc/os-release && echo "deb http://deb.debian.org/debian $VERSION_CODENAME-backports main" >/etc/apt/sources.list.d/backports.list \
 && apt-get update && apt-get install -y --no-install-recommends rsync fuse3 procps curl ca-certificates \
 && apt-get install -y --no-install-recommends -t "$VERSION_CODENAME-backports" gocryptfs \
 && curl -fsSL https://github.com/juicedata/juicefs/releases/download/v1.4.2/juicefs-1.4.2-linux-amd64.tar.gz | tar -xz -C /usr/local/bin juicefs \
 && rm -rf /var/lib/apt/lists/* && groupadd -g 2000 lmshare && useradd -r -m krewbot -G lmshare
DOCKER
# The bucket's TLS certificate, for the name "s3", trusted by the test's container.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=s3 -addext subjectAltName=DNS:s3 \
  -keyout "$certs/private.key" -out "$certs/public.crt" 2>/dev/null
# Readable by the S3 server, which runs as a user of its own.
chmod 0755 "$certs" && chmod 0644 "$certs/private.key"
echo '{"identities":[{"name":"test","credentials":[{"accessKey":"testkey","secretKey":"testsecret123"}],"actions":["Admin","Read","Write","List","Tagging"]}]}' >"$certs/s3.json"
docker network create "$run" >/dev/null
docker run -d --name "$run-s3" --network "$run" --network-alias s3 -v "$certs:/certs:ro" chrislusf/seaweedfs server -dir=/tmp \
  -s3 -s3.port=9000 -s3.cert.file=/certs/public.crt -s3.key.file=/certs/private.key -s3.config=/certs/s3.json >/dev/null
pem=$(openssl genrsa 2048 2>/dev/null | base64 -w0)
# The daemons keep their output open, so the steps write to a file, printed at the end.
docker run -i --rm --privileged --network "$run" -v "$run:/data" -v "$certs/public.crt:/usr/local/share/ca-certificates/s3.crt:ro" \
  -v "$here/volume.sh:/volume.sh:ro" -v "$here/storage.sh:/storage.sh:ro" -v "$here/storage-restore.ts:/opt/krewbot/bin/storage-restore.ts:ro" \
  -e PEM="$pem" "$img" sh -c 'sh -s >/run/out 2>&1; r=$?; cat /run/out; exit $r' <<'STEPS'
set -u
fail() { echo "FAIL: $*"; tail -n 20 /var/log/juicefs.log; exit 1; }
update-ca-certificates >/dev/null 2>&1; export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/s3.crt
echo k1-test > /run/key; export KREWBOT_KEY_FILE=/run/key
printf '{"endpoint":"https://s3:9000","bucket":"lm-storage-test","accessKeyId":"testkey","secretAccessKey":"testsecret123","quotaGb":1,"encryptKey":"%s"}' "$PEM" > /run/files
export KREWBOT_FILES_FILE=/run/files
for i in $(seq 60); do curl -sk https://s3:9000/ >/dev/null 2>&1 && break; sleep 1; done
sh /volume.sh || fail "volume"
sh /storage.sh || fail "first mount"
grep -q '"on"' /run/krewbot/storage.json || fail "status after the first mount: $(cat /run/krewbot/storage.json)"
echo "the person's file" > /data/files/storage/hello; sync
VOL=/run/krewbot-volume/v/.krewbot-volume
# A cut: JuiceFS killed with the index open (its WAL and shm left), the folder gone, nothing unmounted.
cut() { pkill -9 -x juicefs; sleep 1; umount -l /data/files/storage 2>/dev/null; rm -f /run/krewbot/storage.json; }
# The ciphertext of /data/.storage/$1 (gocryptfs: an 18-byte header, 32 bytes more per 4 KiB block): its last byte,
# in the last block's tag, flipped: gocryptfs refuses that block with an I/O error.
tear() {
  n=$(stat -c %s "/data/.storage/$1"); c=$((n + 18 + (n + 4095) / 4096 * 32))
  f=$(find "$VOL" -type f -size "${c}c" | head -1); [ -n "$f" ] || fail "no ciphertext for $1"
  b=$(tail -c 1 "$f" | od -An -tu1 | tr -d ' ')
  printf "$(printf '\\%03o' $(((b + 1) % 256)))" | dd of="$f" bs=1 seek=$((c - 1)) conv=notrunc 2>/dev/null
  # gocryptfs caches nothing it hasn't read: the next read is refused.
  cat "/data/.storage/$1" >/dev/null 2>&1 && fail "$1 not torn"
  echo "torn: $1"
}
boot() {
  sh /storage.sh || fail "mount after a torn $1"
  grep -q "\"$2\"" /run/krewbot/storage.json || fail "status after a torn $1: $(cat /run/krewbot/storage.json)"
  [ "$(cat /data/files/storage/hello)" = "the person's file" ] || fail "the file after a torn $1"
  ls -d /data/.storage/salvage-*/"$1" >/dev/null 2>&1 || fail "the torn $1 not kept"
  echo "repaired: $1 ($2)"
}
# JuiceFS's copy of the index in the bucket, for the last round (first one ~6 minutes after the mount).
for i in $(seq 100); do grep -q "backup metadata succeed" /var/log/juicefs.log && break; sleep 6; done
grep -q "backup metadata succeed" /var/log/juicefs.log || fail "no index copy in the bucket"
cut; [ -e /data/.storage/meta.db-shm ] || fail "no shm after a cut"; tear meta.db-shm; boot meta.db-shm shm
cut; [ -e /data/.storage/meta.db-wal ] || fail "no WAL after a cut"; tear meta.db-wal; boot meta.db-wal wal
cut; tear meta.db; boot meta.db backup
# A clean stop: unmounted, and every file of the index whole on disk.
sh /storage.sh --stop
mountpoint -q /data/files/storage && fail "still mounted after --stop"
for f in /data/.storage/meta.db*; do cat "$f" >/dev/null || fail "$f unreadable after --stop"; done
sh /storage.sh || fail "mount after --stop"
grep -q '"on"' /run/krewbot/storage.json || fail "status after --stop: $(cat /run/krewbot/storage.json)"
echo "PASS"
STEPS
