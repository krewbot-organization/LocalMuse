#!/bin/sh
# The browser machine's firewall (design §14, browser machine), the same shape as the assistant's (firewall.sh). Run as
# root at boot by browser-entrypoint.sh; the agent and Chromium run unprivileged and can't change it. Fails closed:
# any error stops the boot.
#   inbound:  its own assistant, on the agent's port 8801, and replies to connections this machine opened; nothing
#             else (not another assistant, not the cloud)
#   outbound: the internet except port 25; no private addresses at all (it never talks to the cloud, nor to another
#             machine), only the DNS resolvers in /etc/resolv.conf (port 53)
# The assistant's address is the `assistant` of /run/krewbot/browser.json, which the cloud keeps current.
set -eu
CONFIG="${KREWBOT_BROWSER_CONFIG:-/run/krewbot/browser.json}"

assistant=$(sed -nE 's/.*"assistant"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' "$CONFIG")
case "$assistant" in
  *:*) ;;
  *) echo "browser firewall: no assistant address (IPv6) in $CONFIG" >&2; exit 1 ;;
esac
case "$assistant" in *[!0-9a-fA-F:]*) echo "browser firewall: not an address: $assistant" >&2; exit 1 ;; esac
dns=$(awk '/^nameserver/ {print $2}' /etc/resolv.conf | tr '\n' ' ')
d4=""; d6=""
for a in $dns; do case "$a" in *:*) d6="$d6${d6:+, }$a" ;; *) d4="$d4${d4:+, }$a" ;; esac; done
set4() { [ -n "$2" ] && echo "    elements = { $2 }" || true; }

nft -f - <<NFT
table inet krewbot
delete table inet krewbot
table inet krewbot {
  set dns4 { type ipv4_addr; $(set4 x "$d4") }
  set dns6 { type ipv6_addr; $(set4 x "$d6") }

  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ip6 saddr $assistant tcp dport 8801 accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert, packet-too-big } accept
    icmp type { destination-unreachable, time-exceeded } accept
  }

  chain output {
    type filter hook output priority 0; policy accept;
    oif lo accept
    ct state established,related accept
    tcp dport 25 reject with tcp reset
    ip daddr @dns4 meta l4proto { udp, tcp } th dport 53 accept
    ip6 daddr @dns6 meta l4proto { udp, tcp } th dport 53 accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject
    ip6 daddr { fc00::/7, fe80::/10 } reject
    ip6 daddr { ::ffff:0:0/96, 2002::/16, 64:ff9b::a00:0/104, 64:ff9b::ac10:0/108, 64:ff9b::c0a8:0/112, 64:ff9b::6440:0/106, 64:ff9b::a9fe:0/112 } reject
  }
}
NFT
echo "browser firewall: on (assistant: $assistant)"
