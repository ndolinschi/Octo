package main

import (
	"net"
	"testing"
)

// S-6: --no-api-token is refused on an address other computers can reach.
func TestNoAPITokenNeedsALoopbackAddress(t *testing.T) {
	lo := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 8790}
	any := &net.TCPAddr{IP: net.IPv4zero, Port: 8790}
	lan := &net.TCPAddr{IP: net.IPv4(192, 168, 1, 5), Port: 8790}
	if err := checkNoTokenBind(true, lo); err != nil {
		t.Fatalf("loopback without a token: %v", err)
	}
	for _, a := range []net.Addr{any, lan} {
		if err := checkNoTokenBind(true, a); err == nil {
			t.Errorf("%s without a token: accepted", a)
		}
		if err := checkNoTokenBind(false, a); err != nil {
			t.Errorf("%s with a token: %v", a, err)
		}
	}
}
