#!/bin/sh
# Tests firewall.sh in Docker: a "machine" running it, a "gateway" it must still reach (but not be reached by:
# nothing comes in), and "other" (another machine on the private network) it must neither reach nor be reached
# by. The gateway is allowed by its address only (a name isn't resolved), and port 25 is closed even to it while
# 587 isn't. Also checks DNS and the public internet still work. Usage: container/firewall-test.sh
# (server/test/unit/firewall.test.ts checks the rules it writes without Docker.)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
net=lm-fw-test-$$
img=lm-fw-test
cleanup() { docker rm -f "$net-gw" "$net-other" "$net-m" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker build -q -t "$img" - >/dev/null <<'DOCKER'
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nftables curl python3 ca-certificates && rm -rf /var/lib/apt/lists/*
DOCKER
docker network create "$net" >/dev/null
serve='python3 -m http.server 8081 >/dev/null 2>&1'
# The gateway also listens on 25 and 587, standing in for a mail server.
docker run -d --name "$net-gw" --network "$net" "$img" sh -c "python3 -m http.server 25 >/dev/null 2>&1 & python3 -m http.server 587 >/dev/null 2>&1 & $serve" >/dev/null
docker run -d --name "$net-other" --network "$net" "$img" sh -c "$serve" >/dev/null
docker run -d --name "$net-m" --network "$net" --cap-add NET_ADMIN -v "$here/firewall.sh:/fw.sh:ro" "$img" sh -c "$serve" >/dev/null
ip() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
GW=$(ip "$net-gw"); OTHER=$(ip "$net-other"); M=$(ip "$net-m")
sleep 1
fails=0
check() { # check <what> <want: ok|blocked> <container> <url>
  if docker exec "$3" curl -s -o /dev/null -m 3 "$4"; then got=ok; else got=blocked; fi
  if [ "$got" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (wanted $2, got $got)"; fails=$((fails + 1)); fi
}
policy() { docker exec "$net-m" sh -c "mkdir -p /run/krewbot && printf '{\"enforced\":{\"gateway\":{\"url\":\"http://$1:8081\"}}}' > /run/krewbot/policy.json"; }
check "before: the machine reaches other" ok "$net-m" "http://$OTHER:8081/"
check "before: the machine reaches port 25" ok "$net-m" "http://$GW:25/"
# Named by its name (Docker's DNS knows it): not resolved, so a private gateway named this way stays out of reach.
policy "$net-gw"
docker exec "$net-m" sh /fw.sh >/dev/null
check "a gateway named by name isn't let through" blocked "$net-m" "http://$GW:8081/"
# A policy file naming the gateway by its address, as `place` writes it (the Flycast IP).
policy "$GW"
docker exec "$net-m" sh /fw.sh
check "the machine reaches the gateway" ok "$net-m" "http://$GW:8081/"
check "the gateway can't reach the machine" blocked "$net-gw" "http://$M:8081/"
check "port 25 is closed, even to the gateway" blocked "$net-m" "http://$GW:25/"
check "port 587 is open" ok "$net-m" "http://$GW:587/"
check "the machine can't reach another machine" blocked "$net-m" "http://$OTHER:8081/"
check "another machine can't reach it" blocked "$net-other" "http://$M:8081/"
check "no metadata endpoint" blocked "$net-m" "http://169.254.169.254/"
check "DNS and the internet still work" ok "$net-m" "https://example.com/"
# Running it again replaces the rules (a restart), still on.
docker exec "$net-m" sh /fw.sh >/dev/null
check "after a second run, still blocked" blocked "$net-m" "http://$OTHER:8081/"
# No gateway.url: refuses (fail closed).
if docker exec "$net-m" sh -c 'echo {} > /run/krewbot/policy.json && sh /fw.sh' 2>/dev/null; then echo "FAIL ran without a gateway"; fails=$((fails + 1)); else echo "ok   refuses without a gateway.url"; fi
[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
