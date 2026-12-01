package remoteaccess

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

// S-4: the gate marks every request it lets through as a paired device's, so the bridge does not take a loopback
// Host (cloudflared --http-host-header, another proxy) as the local UI.
func TestGateMarksDeviceRequestsAsRemote(t *testing.T) {
	r := newRig(t, "", func(o *Options) {
		o.API = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			writeJSON(w, http.StatusOK, map[string]any{"remote": bridge.IsRemoteDevice(req.Context()), "host": req.Host})
		})
	})
	r.on()
	tok, id := r.pair(false)
	if err := r.m.Confirm(id); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest("GET", r.base()+"/v1/providers", nil)
	req.Host = "127.0.0.1:8790"
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || !strings.Contains(string(b), `"remote":true`) || !strings.Contains(string(b), `"host":"127.0.0.1:8790"`) {
		t.Fatalf("device request with a loopback Host: %d %s", res.StatusCode, b)
	}
}
