# The KrewBot server, headless (design §1, §4, §6, §9). Build from the repo root:
#   docker build -f container/Dockerfile -t krewbot .
# Run (the data volume is required; TS_AUTHKEY and KREWBOT_SECRET_KEY are optional):
#   docker run -d --name krewbot -v krewbot:/data krewbot && docker logs -f krewbot

FROM golang:1.27.5-bookworm AS helper
WORKDIR /src
COPY tailscale-helper/ .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /krewbot-tailscale .

# The firewall's helper (container/netd): sets the one browser-machine address the server's user may reach.
FROM golang:1.27.5-bookworm AS netd
WORKDIR /src
COPY container/netd/ .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /krewbot-netd .

# JuiceFS for the hosted storage folder (container/storage.sh): v1.4.2 (pinned by commit), with only what it uses
# (S3 and SQLite; the release's lite build tags but SQLite). 43 MB instead of the release's 120: a cold boot reads it
# from disk, at ~17 MB/s on Base (measured 2026-12-04: the storage step 5.9 s with the release's binary).
FROM golang:1.27.5-bookworm AS juicefs
RUN git init -q /src && cd /src && git fetch -q --depth 1 https://github.com/juicedata/juicefs 46af7afa9f819b8c9ddafd475fb828d22fe9dd17 \
 && git checkout -q FETCH_HEAD
WORKDIR /src
RUN go build -trimpath -ldflags="-s -w" -o /juicefs \
    -tags nogateway,nowebdav,nocos,nobos,nohdfs,noibmcos,noobs,nooss,noqingstor,nosftp,noswift,noazure,nogs,noufile,nob2,nonfs,nodragonfly,nomysql,nopg,notikv,nobadger,noetcd,nocifs,nostorj,noqiniu,notos,noks3 . \
 && /juicefs version

# ffmpeg for a hosted assistant's live browser as video (server/src/browser/screen-video.ts): only what it uses (the
# screen through XCB, libx264, the mpdecimate and scale filters, FLV out to a pipe), v7.1.2 pinned by commit, built on
# the runtime's base so its libraries match. The libraries the runtime lacks (libx264, libxcb-shm) go in their own folder
# (make install fills lib/ with static libraries the image doesn't need).
FROM oven/bun:1.4.5 AS ffmpeg
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential nasm pkg-config git ca-certificates libx264-dev libxcb1-dev libxcb-shm0-dev
RUN git init -q /src && cd /src && git fetch -q --depth 1 https://github.com/FFmpeg/FFmpeg f893221c8d89cb798b829bebe71d55e1a3f242fd \
 && git checkout -q FETCH_HEAD
WORKDIR /src
RUN ./configure --prefix=/opt/ffmpeg --disable-everything --disable-autodetect --disable-doc --disable-network --disable-ffplay \
      --disable-ffprobe --enable-gpl --enable-libx264 --enable-libxcb --enable-libxcb-shm --enable-indev=xcbgrab \
      --enable-decoder=rawvideo --enable-encoder=libx264 --enable-muxer=flv --enable-protocol=pipe \
      --enable-filter=buffer,buffersink,format,null,scale,mpdecimate \
 && make -j"$(nproc)" && make install \
 && mkdir /opt/ffmpeg/runtime-lib && ldd /opt/ffmpeg/bin/ffmpeg | awk '/libx264|libxcb-shm/ {print $3}' | xargs -I{} cp -L {} /opt/ffmpeg/runtime-lib/ \
 && /opt/ffmpeg/bin/ffmpeg -hide_banner -buildconf >/dev/null
# Their licenses go with them (NOTICE.md): FFmpeg's GPL-2.0 text from this checkout, and the Debian copyright files
# of the libraries copied next to it (x264, GPL-2.0; libxcb-shm), as the image's own packages keep theirs.
RUN cp COPYING.GPLv2 /opt/ffmpeg/COPYING \
 && for d in /usr/share/doc/libx264-[0-9]* /usr/share/doc/libxcb-shm0; do \
      mkdir -p "/opt/ffmpeg/doc/${d##*/}" && cp -L "$d/copyright" "/opt/ffmpeg/doc/${d##*/}/copyright"; done \
 && ls /opt/ffmpeg/doc/libx264-*/copyright

FROM oven/bun:1.4.5
# Xvfb: a virtual screen, so the browser runs with a real window (headless Chrome is what bot checks flag);
# xauth: its cookie, so only the server user can use it.
# curl: the vault's plain sends run it (server/src/vault/plain-run.ts), from a copy only the engine user's sudo rule
# names (below).
# Docs, man pages and translations are never read (no LANG is set; copyright files stay): removed in the
# same layer as the install, or they stay in the image. The same for the Chromium deps below.
# gocryptfs from backports: the stable release's 2.5.1 build switches the user of the whole process for each call, so
# with several users at once (the server, root) a call now and then runs as the wrong one: EPERM or EACCES on mkdir and
# create, and a folder can be left without its gocryptfs.diriv (unreadable afterwards). 2.6 switches per thread; the
# build stops if an older one comes back.
RUN . /etc/os-release \
 && echo "deb http://deb.debian.org/debian $VERSION_CODENAME-backports main" >/etc/apt/sources.list.d/backports.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends git sudo ca-certificates curl ripgrep procps tini xvfb xauth nftables fuse3 rsync fonts-liberation fonts-noto-color-emoji \
 && apt-get install -y --no-install-recommends -t "$VERSION_CODENAME-backports" gocryptfs \
 && gocryptfs -version | grep -Eq '^gocryptfs v?2\.([6-9]|[1-9][0-9])\.' \
 && rm -rf /var/lib/apt/lists/* /usr/share/man/* /usr/share/info/* \
 && find /usr/share/doc -type f ! -name copyright -delete \
 && find /usr/share/locale -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +

WORKDIR /opt/krewbot
COPY server/package.json server/bun.lock ./
# Fixed paths for the engine binaries, so sudo can allow exactly these two. Only the variants they point at
# stay: the others (musl, baseline) are never run, and are about 1 GB. bun's install cache is hard links to
# node_modules: it goes in the same layer, or the removed variants stay in the image.
RUN set -e; bun install --frozen-lockfile --production; rm -rf /root/.bun/install/cache; mkdir bin; \
    arch="$(uname -m)"; [ "$arch" = x86_64 ] && arch=x64; [ "$arch" = aarch64 ] && arch=arm64; \
    ln -s "/opt/krewbot/node_modules/@anthropic-ai/claude-agent-sdk-linux-$arch/claude" bin/claude; \
    oc="node_modules/@opencode/cli-linux-$arch/bin/opencode"; [ -e "$oc" ] || oc="node_modules/@opencode/cli-linux-$arch-baseline/bin/opencode"; \
    ln -s "/opt/krewbot/$oc" bin/opencode; \
    for d in node_modules/@anthropic-ai/claude-agent-sdk-linux-* node_modules/@opencode/cli-linux-*; do \
      case "$(readlink bin/claude) $(readlink bin/opencode)" in *"/opt/krewbot/$d/"*) ;; *) rm -rf "$d" ;; esac; \
    done; test -x bin/claude && test -x bin/opencode; \
    # onnxruntime (the name-finding model, src/telemetry/ner.ts) ships every platform's library: only this one stays.
    for d in node_modules/onnxruntime-node/bin/napi-v3/*/*; do \
      [ "$d" = "node_modules/onnxruntime-node/bin/napi-v3/linux/$arch" ] || rm -rf "$d"; \
    done; test -e "node_modules/onnxruntime-node/bin/napi-v3/linux/$arch/onnxruntime_binding.node"
# The name-finding model for redaction before anything is shared (src/telemetry/ner.ts, design §21, "Redaction"):
# multilingual DistilBERT NER, int8 (129 MB), pinned by revision and checksum. NOTICE.md has its license.
RUN set -e; m=/opt/krewbot/ner/distilbert-base-multilingual-cased-ner-hrl; mkdir -p "$m/onnx"; \
    base=https://huggingface.co/Xenova/distilbert-base-multilingual-cased-ner-hrl/resolve/c2a4dbf593c57f47004c5bc2d3770d311aee9c43; \
    for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json onnx/model_quantized.onnx; do \
      curl -fsSL --retry 3 -o "$m/$f" "$base/$f"; \
    done; \
    echo "24a0b98f4dd4cd92842f5a541272f86f760225a64a29928eddef14bdb2edb986  $m/onnx/model_quantized.onnx" | sha256sum -c -
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# The full Chromium only: it runs with a window on the virtual screen, so the headless shell is never used,
# and Playwright's ffmpeg (VP8, for its recordings) is never used either: the live view's is built above.
RUN bun node_modules/playwright-core/cli.js install --with-deps --no-shell chromium \
 && rm -rf /opt/ms-playwright/ffmpeg-* /var/lib/apt/lists/* /usr/share/man/* /usr/share/info/* \
 && find /usr/share/doc -type f ! -name copyright -delete \
 && find /usr/share/locale -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +
# KrewBot's browser never opens local files (security audit 2026-12-03): it runs as the server user, which
# can read the secrets. Chrome for Testing (what Playwright installs on x86_64), Chromium (arm64) and Chrome each
# read their own policy folder.
RUN for d in /etc/opt/chrome_for_testing /etc/chromium /etc/opt/chrome; do \
      mkdir -p "$d/policies/managed" && printf '{"URLBlocklist": ["file://*"]}\n' > "$d/policies/managed/krewbot.json"; \
    done
COPY server/tsconfig.json ./
COPY server/src ./src
# The release's version (src/core/version.ts): image.yml passes the tag.
ARG KREWBOT_VERSION=dev
ENV KREWBOT_VERSION=$KREWBOT_VERSION
# The server's database schema version (its migrations' count) as a label, readable from the registry without pulling
# the image: a server refuses a database a newer one wrote, so hosted assistants must never be moved back to an image
# with a lower one. fly-image.yml sets it; unset, the label is empty.
ARG KREWBOT_SCHEMA
LABEL krewbot.schema=$KREWBOT_SCHEMA
COPY --from=helper /krewbot-tailscale bin/krewbot-tailscale
COPY container/firewall.sh bin/firewall.sh
COPY --from=netd /krewbot-netd bin/krewbot-netd
COPY container/storage.sh bin/storage.sh
COPY container/storage-restore.ts bin/storage-restore.ts
COPY container/browser-cgroup.sh bin/browser-cgroup.sh
COPY container/volume.sh bin/volume.sh
COPY --chmod=755 container/share-files.sh bin/share-files.sh
COPY --from=juicefs /juicefs /usr/local/bin/juicefs
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /opt/ffmpeg/runtime-lib/ /usr/local/lib/
COPY --from=ffmpeg /opt/ffmpeg/COPYING /opt/ffmpeg/COPYING
COPY --from=ffmpeg /opt/ffmpeg/doc/ /usr/share/doc/
RUN ldconfig && ffmpeg -hide_banner -version >/dev/null && test -s /opt/ffmpeg/COPYING && ls /usr/share/doc/libx264-*/copyright

# The server runs as `krewbot`; the engines (and so the agent's commands) as `agent`. They share only
# the folders the agent works in, through `lmshare` (design §9: the container has no sandbox). The agent's
# home is /data/home (the server creates it), so what it installs for itself survives upgrades. Only
# processes running as `agent` get its ~/.local/bin on PATH (secure_path, and profile.d for login
# shells), never the server's. The vault's plain sends (server/src/vault/plain-run.ts) run as `agent` too, in the
# call's folder (sudo -D), from vault-curl: root's, and runnable but not readable by `agent`, so the kernel keeps
# `agent`'s other processes out of it (no /proc fd, environ or mem, no core dump) while it holds the secrets.
# `lmshare` is `agent`'s own group too, so what it makes elsewhere and moves into the workspace is shared there.
RUN groupadd -g 2000 lmshare \
 && useradd -r -m -d /home/krewbot -s /usr/sbin/nologin -G lmshare krewbot \
 && useradd -r -M -d /data/home -s /bin/bash -G lmshare agent \
 && usermod -g lmshare agent \
 && printf '%s\n' \
    'Defaults:krewbot umask=0007, umask_override, !lecture' \
    'Defaults>agent secure_path="/data/home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"' \
    'krewbot ALL=(agent) NOPASSWD:SETENV: /opt/krewbot/bin/claude, /opt/krewbot/bin/opencode' \
    'krewbot ALL=(agent) CWD=* NOPASSWD: /opt/krewbot/bin/vault-curl' \
    'krewbot ALL=(agent) NOPASSWD: /opt/krewbot/bin/share-files.sh' \
    > /etc/sudoers.d/krewbot && chmod 0440 /etc/sudoers.d/krewbot && visudo -cf /etc/sudoers.d/krewbot \
 && install -o root -g root -m 0711 /usr/bin/curl /opt/krewbot/bin/vault-curl \
 && printf '%s\n' '#!/bin/sh' \
    '# Started as root (a fresh volume can mount /data owned by root): hand /data to the server user, then run as it.' \
    'if [ "$(id -u)" = 0 ]; then' \
    '  # Hosted (a gateway policy names the gateway): the firewall goes up first, or nothing starts.' \
    '  # A hosted machine (the cloud sets KREWBOT_HOSTED=1) never starts without its gateway policy, so never without the firewall.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ] && ! grep -qs "\"gateway\"" /run/krewbot/policy.json; then echo "hosted, but no gateway policy: not starting" >&2; exit 1; fi' \
    '  # Hosted: the volume is encrypted with the assistant'"'"'s key, before anything touches /data, or nothing starts.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ]; then sh /opt/krewbot/bin/volume.sh || exit 1; fi' \
    '  if grep -qs "\"gateway\"" /run/krewbot/policy.json; then sh /opt/krewbot/bin/firewall.sh || exit 1; fi' \
    '  # Hosted: the firewall'"'"'s helper, as root, for the server'"'"'s user alone (its browser machine'"'"'s address; design §14).' \
    '  if grep -qs "\"gateway\"" /run/krewbot/policy.json; then /opt/krewbot/bin/krewbot-netd & fi' \
    '  # Hosted: a connection kept from before a suspend is dead after it (unanswered, no reset). Linux gives up on unacknowledged data after about 3 s instead of about 15 min, so the engine retries on a fresh one.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ]; then echo 3 > /proc/sys/net/ipv4/tcp_retries2 || echo "warning: can'"'"'t set tcp_retries2" >&2; fi' \
    '  # Delivered keys (written root-owned and world-readable by some hosts) are the server user'"'"'s alone, never the agent'"'"'s, the cloud move'"'"'s transfer key and code too; the policy and generation are root'"'"'s, readable.' \
    '  for f in /run/secrets/krewbot_identity /run/secrets/krewbot_key /run/secrets/krewbot_attest /run/secrets/krewbot_move; do' \
    '    if [ -e "$f" ] && ! { chown krewbot:krewbot "$f" && chmod 0400 "$f"; }; then' \
    '      if [ "${KREWBOT_HOSTED:-}" = 1 ]; then echo "can'"'"'t make $f private: not starting" >&2; exit 1; fi' \
    '      echo "warning: can'"'"'t make $f private (a read-only mount?): make sure only its owner can read it" >&2' \
    '    fi' \
    '  done' \
    '  # Hosted, a full volume: its reserve goes first (server/src/core/disk-reserve.ts), so the storage folder'"'"'s mount can write its settings and the server can start; the server tells the person.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ] && [ -e /data/.disk-reserve ] && [ "$(df -Pk /data | awk '"'"'NR==2{print $4}'"'"')" -lt 65536 ]; then rm -f /data/.disk-reserve && : >/data/.disk-reserve-released; fi' \
    '  # Hosted: the storage folder. Without it the server still starts; the folder stays unwritable.' \
    '  if [ -e /run/secrets/krewbot_files ] && ! sh /opt/krewbot/bin/storage.sh; then echo "warning: no storage folder" >&2; fi' \
    '  # Hosted: the browser'"'"'s memory cap (Chrome runs in it, so it can'"'"'t thrash the machine). Without it the server still starts.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ]; then sh /opt/krewbot/bin/browser-cgroup.sh; fi' \
    '  for f in /run/krewbot/policy.json /run/krewbot/generation; do' \
    '    if [ -e "$f" ] && ! { chown root:root "$f" && chmod 0444 "$f"; } && [ "${KREWBOT_HOSTED:-}" = 1 ]; then exit 1; fi' \
    '  done' \
    '  chown krewbot:krewbot /data && chmod 0711 /data' \
    '  # Hosted, serving: root stays the server'"'"'s parent, so a stop (SIGINT or SIGTERM) stops the server, then unmounts the storage folder and writes everything to disk; killed mid-write, the folder'"'"'s index tore.' \
    '  if [ "${KREWBOT_HOSTED:-}" = 1 ] && [ "${1:-serve}" = serve ]; then' \
    '    HOME=$(getent passwd krewbot | cut -d: -f6) setpriv --reuid=krewbot --regid=krewbot --init-groups "$0" "$@" & server=$!' \
    '    trap '"'"'kill -TERM $server 2>/dev/null'"'"' INT TERM' \
    '    while wait $server; r=$?; kill -0 $server 2>/dev/null; do :; done' \
    '    sh /opt/krewbot/bin/storage.sh --stop; exit $r' \
    '  fi' \
    '  HOME=$(getent passwd krewbot | cut -d: -f6) exec setpriv --reuid=krewbot --regid=krewbot --init-groups "$0" "$@"' \
    'fi' \
    '# serve: start a virtual screen for the browser, big enough for its 1280x832 page and toolbar (a stale lock survives a container restart).' \
    'if [ "${1:-serve}" = serve ] && [ -z "$DISPLAY" ] && command -v Xvfb >/dev/null; then' \
    '  # Only the server user may use it (an X client can watch and drive the browser window): a fresh cookie in its own Xauthority, 0600.' \
    '  export XAUTHORITY="$HOME/.Xauthority"' \
    '  rm -f /tmp/.X99-lock "$XAUTHORITY"' \
    '  (umask 077 && xauth -q -f "$XAUTHORITY" add :99 . "$(od -An -N16 -tx1 /dev/urandom | tr -d " \n")") || exit 1' \
    '  Xvfb :99 -auth "$XAUTHORITY" -screen 0 1280x1024x24 -nolisten tcp >/dev/null 2>&1 &' \
    '  export DISPLAY=:99' \
    'fi' \
    'exec bun /opt/krewbot/src/main.ts "$@"' > /usr/local/bin/krewbot && chmod 755 /usr/local/bin/krewbot \
 && printf '%s\n' '# The agent'"'"'s own tools (/data/home/.local/bin) in its login shells too: /etc/profile resets PATH.' \
    'if [ "$(id -un)" = agent ]; then PATH="$HOME/.local/bin:$PATH"; fi' > /etc/profile.d/krewbot-agent.sh \
 && mkdir /data && chown krewbot:krewbot /data && chmod 0711 /data

ENV KREWBOT_DATA_DIR=/data \
    KREWBOT_SECRETS=file \
    KREWBOT_ENGINE_USER=agent \
    KREWBOT_SHARED_GID=2000 \
    KREWBOT_CLAUDE_BIN=/opt/krewbot/bin/claude \
    KREWBOT_OPENCODE_BIN=/opt/krewbot/bin/opencode \
    KREWBOT_VAULT_CURL=/opt/krewbot/bin/vault-curl \
    KREWBOT_TAILSCALE_HELPER=/opt/krewbot/bin/krewbot-tailscale \
    NPM_CONFIG_PREFIX=/data/home/.local
VOLUME /data
EXPOSE 47111
# Starts as root only to take ownership of /data; the krewbot command drops to the krewbot user.
# -s: on Fly the platform's init is PID 1, so tini registers as a subreaper to reap the tools' orphaned children.
ENTRYPOINT ["tini", "-s", "--", "krewbot"]
CMD ["serve"]
