package bridge_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/providers"
)

type fixedProviders struct{}

func (fixedProviders) Snapshot() providers.Response {
	return providers.Response{Providers: []providers.Provider{{
		ID: "claude", AccountDir: "/home/me/acct-work", LoginCommand: "CLAUDE_CONFIG_DIR=/home/me/acct-work claude auth login",
	}}}
}

func getProviders(t *testing.T, h http.Handler) string {
	t.Helper()
	srv := httptest.NewServer(h)
	defer srv.Close()
	// A loopback Host and no Origin: what the local UI sends, and what a tunnel that rewrites Host forwards (S-4).
	res, err := http.Get(srv.URL + "/v1/providers")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("GET /v1/providers: %d %s", res.StatusCode, b)
	}
	return string(b)
}

// S-4: a paired device's request is marked by the remote gate and is never "local", whatever Host it carries.
func TestRemoteDeviceRequestIsNeverLocal(t *testing.T) {
	local := getProviders(t, bridge.New(nil, nil, nil, bridge.WithProviders(fixedProviders{})))
	if !strings.Contains(local, "acct-work") {
		t.Fatalf("the local UI lost the account folder: %s", local)
	}
	// The tunnel's API (NewAPI) never serves the local view, even with a loopback Host.
	viaAPI := getProviders(t, bridge.NewAPI(nil, nil, nil, bridge.WithProviders(fixedProviders{})))
	if strings.Contains(viaAPI, "acct-work") || strings.Contains(viaAPI, "auth login") {
		t.Fatalf("a device saw the account folder or login command through NewAPI: %s", viaAPI)
	}
	// A request the remote gate marked is a device's even on the local handler.
	inner := bridge.New(nil, nil, nil, bridge.WithProviders(fixedProviders{}))
	marked := getProviders(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		inner.ServeHTTP(w, r.WithContext(bridge.WithRemoteDevice(r.Context())))
	}))
	if strings.Contains(marked, "acct-work") {
		t.Fatalf("a marked device request saw the account folder: %s", marked)
	}
}
