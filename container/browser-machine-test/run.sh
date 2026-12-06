#!/bin/sh
# The browser machine end to end (design §14, browser machine), in Docker, with real Chromium on both sides and no real
# account. On a private IPv6 network like the cloud's (fdaa::/16):
#   assistant  the server's real browser code (driver.ts) as user `krewbot`, behind container/firewall.sh and its helper
#              krewbot-netd, with its own Chromium for local sessions and the test site (site.ts) on its loopback
#   browser    the browser machine's image (container/browser.Dockerfile) as the cloud makes it: browser.json and the
#              key delivered, the logins' tmpfs, its firewall (only the assistant may reach port 8801), the same site
#   cloud      a stand-in for the gateway and the admin (cloud.ts): grants, refusals, suspends (docker pause), losses
#   rogue      another "assistant" on the same network, which must not reach the browser machine
# Then the driver's scenarios (data, failover, behaviour) and the firewall's checks. Everything is removed after
# (KEEP=1 keeps the images). Usage, from the repo root: container/browser-machine-test/run.sh [scenario ...]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
p=lmbm
net=$p-net
stage=$(mktemp -d)
results="$stage/results"
: > "$results"
scenarios=${*:-data failover behaviour}
cleanup() {
  [ "${HOLD:-}" = 1 ] && { echo "HOLD=1: left running"; return; }
  docker rm -f $p-assistant $p-browser $p-cloud $p-rogue >/dev/null 2>&1 || true
  docker network rm $net >/dev/null 2>&1 || true
  [ "${KEEP:-}" = 1 ] || docker rmi -f krewbot-bm-e2e krewbot-browser-e2e >/dev/null 2>&1 || true
  rm -rf "$stage"
}
trap cleanup EXIT
docker rm -f $p-assistant $p-browser $p-cloud $p-rogue >/dev/null 2>&1 || true
docker network rm $net >/dev/null 2>&1 || true

echo "== images"
[ "${SKIP_BUILD:-}" = 1 ] || docker build -q --platform linux/amd64 -f "$root/container/browser.Dockerfile" -t krewbot-browser-e2e "$root" >/dev/null
(cd "$root/container/netd" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o "$stage/krewbot-netd" .)
for f in driver site cloud; do (cd "$root/server" && bun build "$here/$f.ts" --target bun --outfile "$stage/$f.js" >/dev/null); done
cp "$root/container/firewall.sh" "$here/assistant-entry.sh" "$stage/"
docker build -q --platform linux/amd64 -f "$here/e2e.Dockerfile" -t krewbot-bm-e2e "$stage" >/dev/null

echo "== network and machines"
docker network create --ipv6 --subnet fdaa:77::/64 $net >/dev/null
ASSISTANT=fdaa:77::10 BROWSER=fdaa:77::20 ROGUE=fdaa:77::30 CLOUD=fdaa:77::40
AID=e2e-assistant
KEY=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')

# The browser machine, as the cloud makes it: its files delivered, started, then suspended until first use.
mkdir -p "$stage/bm/krewbot" "$stage/bm/secrets" "$stage/as/krewbot"
printf '{"aid":"%s","generation":1,"assistant":"%s","port":8801}\n' $AID $ASSISTANT > "$stage/bm/krewbot/browser.json"
printf '%s' "$KEY" > "$stage/bm/secrets/browser_key"
docker create --name $p-browser --platform linux/amd64 --network $net --ip6 $BROWSER --cap-add NET_ADMIN \
  --tmpfs /run/browser-profile:mode=0700 krewbot-browser-e2e >/dev/null
docker cp "$stage/bm/krewbot" $p-browser:/run/krewbot >/dev/null
docker cp "$stage/bm/secrets" $p-browser:/run/secrets >/dev/null
docker start $p-browser >/dev/null
docker cp "$stage/site.js" $p-browser:/tmp/site.js >/dev/null
docker exec -d -u browser $p-browser bun /tmp/site.js
for i in $(seq 1 60); do docker logs $p-browser 2>&1 | grep -q "agent listening" && break; sleep 1; done
docker logs $p-browser 2>&1 | grep -q "agent listening" || { docker logs $p-browser; exit 1; }
sleep 1
docker pause $p-browser >/dev/null

docker run -d --name $p-cloud --platform linux/amd64 --network $net --ip6 $CLOUD -v /var/run/docker.sock:/var/run/docker.sock \
  -e BM_CONTAINER=$p-browser -e ASSISTANT_CONTAINER=$p-assistant -e BM_ADDRESS=$BROWSER -e BM_KEY="$KEY" \
  --entrypoint bun krewbot-bm-e2e /opt/e2e/cloud.js >/dev/null

# The assistant: hosted (a gateway policy naming the cloud's address), so its firewall is up.
printf '{"enforced":{"gateway":{"url":"http://[%s]:18877"}}}\n' $CLOUD > "$stage/as/krewbot/policy.json"
docker create --name $p-assistant --platform linux/amd64 --network $net --ip6 $ASSISTANT --cap-add NET_ADMIN krewbot-bm-e2e >/dev/null
docker cp "$stage/as/krewbot" $p-assistant:/run/krewbot >/dev/null
docker start $p-assistant >/dev/null
docker run -d --name $p-rogue --platform linux/amd64 --network $net --ip6 $ROGUE --entrypoint sleep krewbot-bm-e2e infinity >/dev/null
sleep 3
docker logs $p-assistant 2>&1 | grep -q "firewall: on" || { docker logs $p-assistant; exit 1; }
CHROME=$(docker exec $p-assistant sh -c 'ls /opt/ms-playwright/chromium-*/chrome-linux*/chrome | head -1')

fails=0
for s in $scenarios; do
  echo "== $s"
  if docker exec -u krewbot -e HOME=/home/krewbot -e DISPLAY=:99 -e XAUTHORITY=/home/krewbot/.Xauthority \
    -e CLOUD="http://[$CLOUD]:18877" -e AID=$AID -e KREWBOT_CHROME="$CHROME" -e KREWBOT_LOG="${KREWBOT_LOG:-error}" \
    $p-assistant bun /opt/e2e/driver.js "$s" | tee -a "$results"; then :; else fails=$((fails + 1)); fi
done

echo "== firewall"
# Awake for these: a suspended machine answers nobody.
[ "$(docker inspect -f '{{.State.Status}}' $p-browser)" = paused ] && docker unpause $p-browser >/dev/null
health="http://[$BROWSER]:8801/v1/health"
check() { # check <what> <want> <got>
  if [ "$2" = "$3" ]; then echo "{\"ok\":true,\"name\":\"$1\"}"; else echo "{\"ok\":false,\"name\":\"$1\",\"want\":\"$2\",\"got\":\"$3\"}"; fails=$((fails + 1)); fi
}
code() { docker exec "$@" curl -s -o /dev/null -m 5 -w '%{http_code}' "$health" || true; }
check "the server's user reaches its browser machine, which wants the key" 403 "$(code -u krewbot $p-assistant)"
check "the agent's shell (user agent) can't reach the browser machine" 000 "$(code -u agent $p-assistant)"
check "another assistant can't reach the browser machine" 000 "$(code $p-rogue)"
check "the browser machine can't reach another machine on the private network" 000 "$(docker exec -u browser $p-browser bun -e "fetch('http://[$CLOUD]:18877/test/log',{signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status),()=>console.log('000'))")"
check "the browser machine runs its agent as user browser, not root" browser "$(docker exec $p-browser ps -o user= -C bun | sort -u | grep -v root | head -1)"

echo "== result"
ok=$(grep -c '"ok":true' "$results" || true)
bad=$(grep -c '"ok":false' "$results" || true)
echo "driver checks: $ok passed, $bad failed; other failures: $fails"
[ "$bad" = 0 ] && [ "$fails" = 0 ]
