// krewbot-tailscale embeds Tailscale (tsnet) for the KrewBot server (design §4).
//
// It joins the tailnet as its own userspace node. In serve mode (a server) it serves HTTPS on the
// node's ts.net name with a Tailscale certificate and reverse-proxies to the KrewBot server's tailnet
// listener. In dial mode (a Mac in Connect mode) it offers the app a SOCKS5 proxy on 127.0.0.1 that
// reaches ts.net names only, guarded by a per-launch username and password from the environment; TLS to
// the server stays end to end. It reports its state as JSON lines on stdout (the sign-in link, the node
// name, the proxy address). It never sees KrewBot's own credentials, and KrewBot never sees
// Tailscale's.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/krewbot-organization/localmuse/tailscale-helper/proxy"
	"tailscale.com/tsnet"
)

type status struct {
	State    string   `json:"state"` // starting | needs_login | running | error
	LoginURL string   `json:"loginUrl,omitempty"`
	DNSName  string   `json:"dnsName,omitempty"`
	Peers    []string `json:"peers,omitempty"` // host names of the other nodes on the tailnet
	Error    string   `json:"error,omitempty"`
	Proxy    string   `json:"proxy,omitempty"` // dial mode: the SOCKS5 address, e.g. 127.0.0.1:53123
}

var lastLine string

func emit(s status) {
	b, _ := json.Marshal(s)
	line := string(b)
	if line == lastLine {
		return
	}
	lastLine = line
	fmt.Println(line)
}

func main() {
	dir := flag.String("dir", "", "state folder")
	hostname := flag.String("hostname", "krewbot1", "node name on the tailnet")
	mode := flag.String("mode", "serve", "serve (a KrewBot server) or dial (a Mac in Connect mode)")
	target := flag.String("target", "", "serve mode: KrewBot tailnet listener, e.g. http://127.0.0.1:47112")
	flag.Parse()
	if *dir == "" || (*mode == "serve" && *target == "") || (*mode != "serve" && *mode != "dial") {
		log.Fatal("--dir is required, with --mode dial or --target for serve mode")
	}
	var targetURL *url.URL
	if *mode == "serve" {
		u, err := url.Parse(*target)
		if err != nil {
			log.Fatal(err)
		}
		targetURL = u
	}
	proxyUser, proxyPass := os.Getenv("KREWBOT_PROXY_USER"), os.Getenv("KREWBOT_PROXY_PASSWORD")
	if *mode == "dial" && (proxyUser == "" || proxyPass == "") {
		log.Fatal("dial mode needs KREWBOT_PROXY_USER and KREWBOT_PROXY_PASSWORD")
	}

	srv := &tsnet.Server{
		Dir:      *dir,
		Hostname: *hostname,
		AuthKey:  os.Getenv("TS_AUTHKEY"),
		Logf:     func(string, ...any) {},
		UserLogf: func(string, ...any) {},
	}
	defer srv.Close()

	emit(status{State: "starting"})
	if err := srv.Start(); err != nil {
		emit(status{State: "error", Error: err.Error()})
		os.Exit(1)
	}
	lc, err := srv.LocalClient()
	if err != nil {
		emit(status{State: "error", Error: err.Error()})
		os.Exit(1)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	serving := false
	proxyAddr := ""
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		st, err := lc.Status(ctx)
		if err == nil {
			switch st.BackendState {
			case "NeedsLogin":
				emit(status{State: "needs_login", LoginURL: st.AuthURL})
			case "Running":
				dns := ""
				if st.Self != nil {
					dns = strings.TrimSuffix(st.Self.DNSName, ".")
				}
				if !serving && *mode == "serve" {
					ln, err := srv.ListenTLS("tcp", ":443")
					if err != nil {
						// Usually MagicDNS or HTTPS certificates are off in the tailnet's admin console. Say so
						// and try again on the next tick, so turning them on works without a restart.
						emit(status{State: "error", Error: "listen: " + err.Error()})
						break
					}
					proxy := httputil.NewSingleHostReverseProxy(targetURL)
					go func() { _ = http.Serve(ln, proxy) }()
					serving = true
					// Get the ts.net certificate now: issuing it can take longer than a phone waits for its
					// first connection. Handshakes fetch it themselves if this fails.
					go func() {
						cctx, ccancel := context.WithTimeout(ctx, 2*time.Minute)
						defer ccancel()
						_, _, _ = lc.CertPair(cctx, dns)
					}()
				}
				if !serving && *mode == "dial" {
					addr, err := proxy.Serve(srv.Dial, proxyUser, proxyPass)
					if err != nil {
						emit(status{State: "error", Error: "proxy: " + err.Error()})
						os.Exit(1)
					}
					proxyAddr = addr
					serving = true
				}
				var peers []string
				for _, p := range st.Peer {
					peers = append(peers, p.HostName)
				}
				emit(status{State: "running", DNSName: dns, Peers: peers, Proxy: proxyAddr})
			default:
				emit(status{State: "starting"})
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
