package main

import (
	"strings"
	"testing"
)

func TestParse(t *testing.T) {
	good := []string{"fdaa:0:1::3", "fdaa:7:3f::2\n", " FDAA::1 "}
	for _, s := range good {
		if _, err := parse(s); err != nil {
			t.Errorf("%q refused: %v", s, err)
		}
	}
	bad := []string{"", "10.0.0.1", "::ffff:10.0.0.1", "fdab::1", "fc00::1", "2001:db8::1", "fdaa::1%eth0", "fdaa::1; flush ruleset", "fdaa::1 }\nflush ruleset", "localhost", strings.Repeat("f", 60)}
	for _, s := range bad {
		if _, err := parse(s); err == nil {
			t.Errorf("%q accepted", s)
		}
	}
}

func TestRuleset(t *testing.T) {
	a, _ := parse("fdaa:0:1::3")
	want := "flush set inet krewbot browser6\nadd element inet krewbot browser6 { fdaa:0:1::3 }\n"
	if got := ruleset(a); got != want {
		t.Errorf("got %q", got)
	}
}
