// Package proxy is the Connect-mode SOCKS5 proxy (design §4, decisions of 2026-11-08): the Mac app reaches
// a KrewBot server's ts.net name through it; nothing else is reachable.
package proxy

import (
	"context"
	"fmt"
	"net"
	"strings"

	"tailscale.com/net/socks5"
)

// Dial opens a connection, e.g. tsnet.Server.Dial.
type Dial func(ctx context.Context, network, addr string) (net.Conn, error)

// TailnetOnly lets through ts.net names only: the proxy is for reaching a KrewBot server, not a way out
// to the internet or to the tailnet's other machines by address.
func TailnetOnly(dial Dial) Dial {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		if !strings.HasSuffix(strings.TrimSuffix(host, "."), ".ts.net") {
			return nil, fmt.Errorf("only ts.net names are reachable through this proxy: %s", host)
		}
		return dial(ctx, network, addr)
	}
}

// Serve runs the proxy on 127.0.0.1 (a free port) and returns its address.
func Serve(dial Dial, user, password string) (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	s := &socks5.Server{Logf: func(string, ...any) {}, Username: user, Password: password, Dialer: TailnetOnly(dial)}
	go func() { _ = s.Serve(ln) }()
	return ln.Addr().String(), nil
}
