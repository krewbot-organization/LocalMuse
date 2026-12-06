# The browser machine (design §14, browser machine): a hosted assistant's second machine, where a browser session runs
# after the assistant's shared CPU was throttled. Built from the same repo and commit as the assistant's image
# (container/Dockerfile), with the same base, the same Playwright Chromium and the same ffmpeg, so the logins move
# between them; only what it runs: Chromium, a virtual screen, the encoder, its firewall and the agent
# (server/src/browser-machine/agent.ts, bundled with what it imports). Build from the repo root:
#   docker build -f container/browser.Dockerfile -t krewbot-browser .
# The cloud delivers /run/krewbot/browser.json ({aid, generation, assistant, port}) and /run/secrets/browser_key.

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

# The agent and what it imports, as one file: no node_modules on the machine.
FROM oven/bun:1.4.5 AS agent
WORKDIR /src
COPY server/tsconfig.json ./
COPY server/src ./src
RUN bun build src/browser-machine/agent.ts --target bun --outfile /browser-agent.js

FROM oven/bun:1.4.5
# Xvfb + xauth: the virtual screen (never headless: bot checks flag it), only the agent's user may use it. nftables: its
# firewall. tini: init. The fonts as on the assistant, so pages look the same there.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates procps tini xvfb xauth nftables fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* /usr/share/man/* /usr/share/info/* \
 && find /usr/share/doc -type f ! -name copyright -delete \
 && find /usr/share/locale -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# The assistant's Chromium exactly: Playwright at the version server/bun.lock pins (a profile must never go to an older
# Chromium), only the full Chromium, then Playwright itself goes.
COPY server/bun.lock /tmp/pw/bun.lock
RUN set -e; cd /tmp/pw; v=$(sed -nE 's/.*"playwright-core": \["playwright-core@([0-9.]+)".*/\1/p' bun.lock | head -1); test -n "$v"; \
    echo '{}' > package.json; bun add "playwright-core@$v" >/dev/null; \
    bun node_modules/playwright-core/cli.js install --with-deps --no-shell chromium; \
    cd /; rm -rf /tmp/pw /root/.bun/install/cache /opt/ms-playwright/ffmpeg-* /var/lib/apt/lists/* /usr/share/man/* /usr/share/info/*; \
    find /usr/share/doc -type f ! -name copyright -delete; \
    find /usr/share/locale -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +
# Pages never open local files.
RUN for d in /etc/opt/chrome_for_testing /etc/chromium /etc/opt/chrome; do \
      mkdir -p "$d/policies/managed" && printf '{"URLBlocklist": ["file://*"]}\n' > "$d/policies/managed/krewbot.json"; \
    done
COPY --from=ffmpeg /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /opt/ffmpeg/runtime-lib/ /usr/local/lib/
COPY --from=ffmpeg /opt/ffmpeg/COPYING /opt/ffmpeg/COPYING
COPY --from=ffmpeg /opt/ffmpeg/doc/ /usr/share/doc/
RUN ldconfig && ffmpeg -hide_banner -version >/dev/null
RUN useradd -r -m -d /home/browser -s /usr/sbin/nologin browser
WORKDIR /opt/krewbot
COPY --from=agent /browser-agent.js browser-agent.js
COPY container/browser-firewall.sh container/browser-entrypoint.sh ./
ENV KREWBOT_LOG=info
ENTRYPOINT ["tini", "-s", "--", "sh", "/opt/krewbot/browser-entrypoint.sh"]
