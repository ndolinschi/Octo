package bridge_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

// S-6: without an API token, a request from this machine that names a foreign host (DNS rebinding) is refused.
func TestNoTokenBridgeRefusesForeignHost(t *testing.T) {
	srv := httptest.NewServer(bridge.New(nil, nil, nil, bridge.WithLoopbackBind(true)))
	defer srv.Close()
	get := func(host string) int {
		req, _ := http.NewRequest("GET", srv.URL+"/health", nil)
		if host != "" {
			req.Host = host
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	for _, h := range []string{"evil.example", "evil.example:8790", "127.0.0.1.nip.io"} {
		if got := get(h); got != http.StatusForbidden {
			t.Errorf("Host %q: %d, want 403", h, got)
		}
	}
	for _, h := range []string{"", "localhost:8790", "127.0.0.1:8790", "[::1]:8790"} {
		if got := get(h); got != http.StatusOK {
			t.Errorf("Host %q: %d, want 200", h, got)
		}
	}
	// With a token the token is the guard: a foreign Host without it is 401, as before.
	tok := httptest.NewServer(bridge.New(nil, nil, nil, bridge.WithLoopbackBind(true), bridge.WithAPIToken("0123456789abcdef0123")))
	defer tok.Close()
	req, _ := http.NewRequest("GET", tok.URL+"/v1/config", nil)
	req.Host = "evil.example"
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("token bridge, foreign Host, no token: %d, want 401", res.StatusCode)
	}
}
