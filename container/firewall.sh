#!/bin/sh
# The in-VM firewall for hosted machines (design §4). Run as root at boot, before the server
# drops its privileges; the server and the agent run unprivileged and can't change it. Fails closed: any error
# stops the boot.
#   inbound:  replies to connections this machine opened; nothing else, not even from the gateway
#   outbound: the internet except port 25 (465 and 587 stay open); not other private addresses (Fly's 6PN,
#             RFC 1918, CGNAT) or metadata endpoints, except the gateway and the DNS resolvers in
#             /etc/resolv.conf (port 53), and the assistant's own browser machine (design §14) on its port 8801, for
#             the server's user only (never `agent`): the set `browser6` starts empty, and its one element is set at
#             run time by the root helper krewbot-netd (container/netd), when the server is granted the machine
# The gateway's address is fixed, never resolved here: FIREWALL_GATEWAY (space-separated addresses), else the
# host of the policy file's gateway.url when it's an address (a pool's private gateway: its Flycast IP). A name
# there is a public gateway, reached as any internet host.
set -eu
POLICY="${KREWBOT_POLICY_FILE:-/run/krewbot/policy.json}"

gw="${FIREWALL_GATEWAY:-}"
if [ -z "$gw" ]; then
  host=$(sed -nE 's/.*"gateway"[^}]*"url"[[:space:]]*:[[:space:]]*"https?:\/\/(\[[^]]*\]|[^:/"]*).*/\1/p' "$POLICY" | tr -d '[]')
  [ -n "$host" ] || { echo "firewall: no gateway.url in $POLICY" >&2; exit 1; }
  # An address (IPv6 has a colon, IPv4 only digits and dots) is allowed; a name is left out.
  case "$host" in *:*) gw="$host" ;; *[!0-9.]*) ;; *) gw="$host" ;; esac
fi
for a in $gw; do
  # An IPv6 address is hex digits and colons only: anything else would be written into the ruleset as it is.
  case "$a" in
    *:*) case "$a" in *[!0-9a-fA-F:]*) echo "firewall: the gateway must be an address, not a name ($a)" >&2; exit 1 ;; esac ;;
    *[!0-9.]* | "") echo "firewall: the gateway must be an address, not a name ($a)" >&2; exit 1 ;;
  esac
done
dns=$(awk '/^nameserver/ {print $2}' /etc/resolv.conf | tr '\n' ' ')
# The server's user: the only one that may reach the browser machine. Without that user there's no such rule.
srv=$(id -u "${KREWBOT_SERVER_USER:-krewbot}" 2>/dev/null || true)
browser=""
[ -n "$srv" ] && browser="meta skuid $srv ip6 daddr @browser6 tcp dport 8801 accept"

v4=""; v6=""
for a in $gw; do case "$a" in *:*) v6="$v6${v6:+, }$a" ;; *) v4="$v4${v4:+, }$a" ;; esac; done
d4=""; d6=""
for a in $dns; do case "$a" in *:*) d6="$d6${d6:+, }$a" ;; *) d4="$d4${d4:+, }$a" ;; esac; done
set4() { [ -n "$2" ] && echo "    elements = { $2 }" || true; }

nft -f - <<NFT
table inet krewbot
delete table inet krewbot
table inet krewbot {
  set gw4 { type ipv4_addr; $(set4 x "$v4") }
  set gw6 { type ipv6_addr; $(set4 x "$v6") }
  set dns4 { type ipv4_addr; $(set4 x "$d4") }
  set dns6 { type ipv6_addr; $(set4 x "$d6") }
  set browser6 { type ipv6_addr; }

  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert, packet-too-big } accept
    icmp type { destination-unreachable, time-exceeded } accept
  }

  chain output {
    type filter hook output priority 0; policy accept;
    oif lo accept
    $browser
    tcp dport 25 reject with tcp reset
    ip daddr @gw4 accept
    ip6 daddr @gw6 accept
    ip daddr @dns4 meta l4proto { udp, tcp } th dport 53 accept
    ip6 daddr @dns6 meta l4proto { udp, tcp } th dport 53 accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject
    ip6 daddr { fc00::/7, fe80::/10 } reject
    # The same private ranges reached another way: IPv4-mapped, 6to4, and NAT64 to private IPv4.
    ip6 daddr { ::ffff:0:0/96, 2002::/16, 64:ff9b::a00:0/104, 64:ff9b::ac10:0/108, 64:ff9b::c0a8:0/112, 64:ff9b::6440:0/106, 64:ff9b::a9fe:0/112 } reject
  }
}
NFT
echo "firewall: on (gateway: ${gw:-public, by name})"
