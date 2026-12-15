package remoteaccess

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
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

func TestGateDeniesRemotePatchModelsLimitFallback(t *testing.T) {
	var apiCalls atomic.Int32
	r := newRig(t, "", func(o *Options) {
		o.API = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			apiCalls.Add(1)
			writeJSON(w, http.StatusOK, map[string]any{"id": "p1", "method": req.Method})
		})
	})
	r.on()
	tok, id := r.pair(false)
	if err := r.m.Confirm(id); err != nil {
		t.Fatal(err)
	}

	patchReq, _ := http.NewRequest(
		"PATCH",
		r.base()+"/v1/projects/p1",
		bytes.NewBufferString(`{"models":{"limit_fallback":["acp:codex"]}}`),
	)
	patchReq.Header.Set("Authorization", "Bearer "+tok)
	patchReq.Header.Set("Content-Type", "application/json")
	patchRes, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	defer patchRes.Body.Close()
	patchBody, _ := io.ReadAll(patchRes.Body)
	if patchRes.StatusCode != http.StatusForbidden || !strings.Contains(string(patchBody), "remote_forbidden") {
		t.Fatalf("PATCH /v1/projects/p1 from device = %d %s, want 403 remote_forbidden", patchRes.StatusCode, patchBody)
	}
	if apiCalls.Load() != 0 {
		t.Fatalf("PATCH reached upstream API handler %d times, want 0", apiCalls.Load())
	}

	getReq, _ := http.NewRequest("GET", r.base()+"/v1/projects/p1", nil)
	getReq.Header.Set("Authorization", "Bearer "+tok)
	getRes, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatal(err)
	}
	defer getRes.Body.Close()
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/projects/p1 from device = %d, want 200", getRes.StatusCode)
	}
	if apiCalls.Load() != 1 {
		t.Fatalf("GET upstream API calls = %d, want 1", apiCalls.Load())
	}
}
