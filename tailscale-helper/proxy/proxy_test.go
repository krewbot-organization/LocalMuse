package proxy

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"net/url"
	"testing"
	"time"

	"golang.org/x/net/proxy"
)

// A real SOCKS5 client through the proxy: ts.net names go through with the right password; anything
// else, or the wrong password, doesn't.
func TestTailnetOnlyWithPassword(t *testing.T) {
	backend, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go http.Serve(backend, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("host=" + r.Host)) }))
	var dialed []string
	toBackend := func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed = append(dialed, addr)
		var d net.Dialer
		return d.DialContext(ctx, network, backend.Addr().String())
	}
	addr, err := Serve(toBackend, "u", "secret")
	if err != nil {
		t.Fatal(err)
	}

	get := func(user, pass, target string) (string, error) {
		d, err := proxy.SOCKS5("tcp", addr, &proxy.Auth{User: user, Password: pass}, &net.Dialer{Timeout: 3 * time.Second})
		if err != nil {
			return "", err
		}
		u, _ := url.Parse(target)
		conn, err := d.Dial("tcp", u.Host)
		if err != nil {
			return "", err
		}
		defer conn.Close()
		req, _ := http.NewRequest("GET", target, nil)
		if err := req.Write(conn); err != nil {
			return "", err
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), req)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		b := make([]byte, 100)
		n, _ := resp.Body.Read(b)
		return string(b[:n]), nil
	}

	body, err := get("u", "secret", "http://krewbot1.tail1234.ts.net:443/health")
	if err != nil || body != "host=krewbot1.tail1234.ts.net:443" {
		t.Fatalf("ts.net through the proxy: %q %v", body, err)
	}
	if len(dialed) != 1 || dialed[0] != "krewbot1.tail1234.ts.net:443" {
		t.Fatalf("the name must reach the tailnet dialer unresolved: %v", dialed)
	}
	if _, err := get("u", "wrong", "http://krewbot1.tail1234.ts.net:443/"); err == nil {
		t.Fatal("wrong password got through")
	}
	for _, target := range []string{"http://example.com:80/", "http://100.64.0.7:443/", "http://krewbot1.ts.net.evil.com:443/"} {
		if _, err := get("u", "secret", target); err == nil {
			t.Fatalf("%s got through", target)
		}
	}
	if len(dialed) != 1 {
		t.Fatalf("refused targets must not be dialed: %v", dialed)
	}
}
