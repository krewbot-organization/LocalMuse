# krewbot-tailscale

The embedded Tailscale (`tsnet`) helper, bundled in the Mac app and the container image (design §4). It
joins the tailnet as its own userspace node and reports its state as JSON lines on stdout.

| Mode | Used by | What it does |
| --- | --- | --- |
| `serve` (default) | a KrewBot server | HTTPS on the node's ts.net name, reverse-proxied to `--target` |
| `dial` | a Mac in Connect mode | a SOCKS5 proxy on 127.0.0.1 (`proxy` in the status) that reaches ts.net names only, with the username and password from `KREWBOT_PROXY_USER` / `KREWBOT_PROXY_PASSWORD` |

`./build.sh` builds it; `go test ./...` tests the proxy. `socksfixture/` is the proxy with every ts.net
name pointed at this machine, for the Swift package's end-to-end test.
