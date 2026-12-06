// socksfixture is the Connect-mode proxy for tests: the real rules (proxy.TailnetOnly, the password), but
// every ts.net name is this machine, so a client test can reach a local listener as "<x>.ts.net".
// Prints the proxy address on the first line.
package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"os"

	"github.com/krewbot-organization/localmuse/tailscale-helper/proxy"
)

func main() {
	local := func(ctx context.Context, network, addr string) (net.Conn, error) {
		_, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		var d net.Dialer
		return d.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
	}
	addr, err := proxy.Serve(local, os.Getenv("KREWBOT_PROXY_USER"), os.Getenv("KREWBOT_PROXY_PASSWORD"))
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(addr)
	select {}
}
