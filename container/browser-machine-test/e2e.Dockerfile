# The browser-machine end-to-end test's own image (run.sh): the browser machine's image (the same Chromium, Xvfb,
# ffmpeg and nftables an assistant has) plus the users of the assistant's image, its firewall and the firewall's
# helper, the docker CLI (the cloud's stand-in plays suspends with it) and the test's scripts. Used for the
# "assistant", the cloud's stand-in and a second, rogue "assistant".
ARG BASE=krewbot-browser-e2e
FROM docker:27.5-cli AS cli
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
RUN useradd -r -m -d /home/krewbot -s /usr/sbin/nologin krewbot \
 && useradd -r -m -d /home/agent -s /bin/bash agent \
 && mkdir /data && chown krewbot:krewbot /data
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY krewbot-netd firewall.sh /opt/krewbot/bin/
COPY driver.js site.js cloud.js assistant-entry.sh /opt/e2e/
ENTRYPOINT ["tini", "-s", "--", "sh", "/opt/e2e/assistant-entry.sh"]
