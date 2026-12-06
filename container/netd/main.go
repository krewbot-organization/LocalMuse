// krewbot-netd: the hosted assistant's one firewall change at run time (design §14, browser machine). Started as root
// by the entrypoint before it drops privileges, it listens on a unix socket only the server's user can open, and takes
// one line: an address in the cloud's private network (fdaa::/16), the assistant's browser machine. It replaces the one
// element of the firewall's `browser6` set with it (container/firewall.sh lets only the server's user reach that
// address, on the browser machine's port). Nothing else: no other command, no other range, no other set.
package main

import (
	"bufio"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"time"
)

// The cloud's private network: the only addresses a browser machine has.
var private = netip.MustParsePrefix("fdaa::/16")

// parse checks one request line: an IPv6 address inside the private network, in its plain form.
func parse(line string) (netip.Addr, error) {
	s := strings.TrimSpace(line)
	if len(s) == 0 || len(s) > 45 {
		return netip.Addr{}, fmt.Errorf("not an address")
	}
	a, err := netip.ParseAddr(s)
	if err != nil || a.Zone() != "" || !a.Is6() || a.Is4In6() || !private.Contains(a) {
		return netip.Addr{}, fmt.Errorf("not an address in %s", private)
	}
	return a, nil
}

// ruleset replaces the set's one element (flush and add in one transaction).
func ruleset(a netip.Addr) string {
	return fmt.Sprintf("flush set inet krewbot browser6\nadd element inet krewbot browser6 { %s }\n", a.String())
}

func apply(nft string, a netip.Addr) error {
	cmd := exec.Command(nft, "-f", "-")
	cmd.Stdin = strings.NewReader(ruleset(a))
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("nft: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func serve(c net.Conn, nft string) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	line, err := bufio.NewReader(&limited{c, 64}).ReadString('\n')
	if err != nil {
		fmt.Fprintln(c, "error")
		return
	}
	a, err := parse(line)
	if err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd: refused:", err)
		fmt.Fprintln(c, "error")
		return
	}
	if err := apply(nft, a); err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd:", err)
		fmt.Fprintln(c, "error")
		return
	}
	fmt.Fprintf(os.Stderr, "krewbot-netd: browser machine address set (%s)\n", a)
	fmt.Fprintln(c, "ok")
}

// limited reads at most n bytes in all: a request is one short line.
type limited struct {
	c net.Conn
	n int
}

func (l *limited) Read(p []byte) (int, error) {
	if l.n <= 0 {
		return 0, fmt.Errorf("too long")
	}
	if len(p) > l.n {
		p = p[:l.n]
	}
	k, err := l.c.Read(p)
	l.n -= k
	return k, err
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	path := env("KREWBOT_NETD_SOCKET", "/run/krewbot/netd.sock")
	owner := env("KREWBOT_NETD_USER", "krewbot")
	nft := env("KREWBOT_NETD_NFT", "nft")
	u, err := user.Lookup(owner)
	if err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd:", err)
		os.Exit(1)
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd:", err)
		os.Exit(1)
	}
	if err := os.Chown(path, uid, gid); err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd:", err)
		os.Exit(1)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "krewbot-netd:", err)
		os.Exit(1)
	}
	for {
		c, err := l.Accept()
		if err != nil {
			continue
		}
		// One at a time: the requests are rare and each is one nft call.
		serve(c, nft)
	}
}
