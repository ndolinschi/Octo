package remoteaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

func TestLANWorksWithoutCloudflared(t *testing.T) {
	ports := make(chan int, 4)
	var advCalls atomic.Int32
	var stopped atomic.Bool

	r := newRig(t, "", func(o *Options) {
		o.LANAddr = "127.0.0.1:0"
		o.HostName = "MacBook Test"
		o.Find = func(context.Context) Cloudflared {
			return Cloudflared{Found: false, Install: "brew install cloudflared"}
		}
		o.OnListen = func(p int) { ports <- p }
		o.Advertise = func(_ context.Context, name string, port int, hostID string) (func(), bool) {
			if name != "MacBook Test" || port <= 0 || !strings.HasPrefix(hostID, "host_") {
				t.Errorf("unexpected advertise args: name=%q port=%d hostID=%q", name, port, hostID)
			}
			advCalls.Add(1)
			return func() { stopped.Store(true) }, true
		}
	})

	if _, err := r.m.EnableLAN(false); err == nil {
		t.Fatal("first EnableLAN without ack should fail")
	}
	st, err := r.m.EnableLAN(true)
	if err != nil {
		t.Fatal(err)
	}
	if st.State != StateOff || st.LAN.State != StateOn || len(st.LAN.URLs) == 0 || !st.LAN.MDNS {
		t.Fatalf("unexpected LAN status: %+v", st)
	}
	if st.HostID == "" || st.HostName != "MacBook Test" {
		t.Fatalf("missing host metadata: %+v", st)
	}
	if advCalls.Load() != 1 {
		t.Fatalf("advertise calls = %d, want 1", advCalls.Load())
	}
	select {
	case p := <-ports:
		if p != st.LAN.Port {
			t.Fatalf("OnListen(%d), want %d", p, st.LAN.Port)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("OnListen not called for LAN")
	}

	st, err = r.m.IssueCode()
	if err != nil {
		t.Fatal(err)
	}
	if st.Pairing == nil || st.Pairing.LANLink == "" || !strings.HasPrefix(st.Pairing.URI, "octo://pair?") {
		t.Fatalf("pairing missing LAN/URI fields: %+v", st.Pairing)
	}
	parsed, err := url.Parse(st.Pairing.URI)
	if err != nil {
		t.Fatal(err)
	}
	q := parsed.Query()
	if q.Get("code") != st.Pairing.Code || q.Get("id") != st.HostID || q.Get("name") != "MacBook Test" || q.Get("lan") != st.LAN.URLs[0] {
		t.Fatalf("unexpected octo://pair query: %v", q)
	}

	// Claim directly over LAN listener.
	claimBody, _ := json.Marshal(map[string]string{"code": st.Pairing.Code, "name": "My iPad"})
	res, err := http.Post(st.LAN.URLs[0]+"/pair/claim", "application/json", bytes.NewReader(claimBody))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(res.Body)
		t.Fatalf("LAN claim status=%d body=%s", res.StatusCode, raw)
	}
	var cr ClaimResult
	if err := json.NewDecoder(res.Body).Decode(&cr); err != nil {
		t.Fatal(err)
	}
	if cr.HostID != st.HostID || cr.HostName != "MacBook Test" || !strings.HasPrefix(cr.Token, TokenPrefix) {
		t.Fatalf("unexpected ClaimResult: %+v", cr)
	}

	// DisableLAN shuts down listener and mDNS cleanly.
	off := r.m.DisableLAN()
	if off.LAN.State != StateOff || !stopped.Load() {
		t.Fatalf("DisableLAN did not stop listener/mDNS cleanly: %+v stopped=%v", off.LAN, stopped.Load())
	}
}

func TestLANFullWorkspaceGatingAndTunnelIsolation(t *testing.T) {
	r := newRig(t, "", func(o *Options) {
		o.LANAddr = "127.0.0.1:0"
		o.DisableMDNS = true
	})
	stTunnel := r.on()
	stLAN, err := r.m.EnableLAN(true)
	if err != nil {
		t.Fatal(err)
	}
	lanBase := stLAN.LAN.URLs[0]
	tunnelBase := "http://" + stTunnel.Listen

	tok, devID := r.pair(true)

	call := func(base, method, path string, body any) resp {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, base+path, rd)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+tok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		out := resp{status: res.StatusCode, header: res.Header, raw: string(b)}
		_ = json.Unmarshal(b, &out.body)
		return out
	}

	// 1. With FullWorkspace=false (default), workspace routes are refused even on LAN.
	if res := call(lanBase, "PUT", "/v1/projects/p1/files/content", map[string]string{"content": "x"}); res.status != 403 || res.code() != "remote_forbidden" {
		t.Fatalf("default LAN file write = %d %s, want 403 remote_forbidden", res.status, res.raw)
	}
	if res := call(lanBase, "POST", "/v1/projects/p1/approvals/a1", map[string]string{"decision": "allow_always"}); res.status != 403 || res.code() != "remote_decision_forbidden" {
		t.Fatalf("default LAN allow_always = %d %s", res.status, res.raw)
	}
	if res := call(lanBase, "GET", "/pair/me", nil); res.status != 200 || res.body["transport"] != "lan" || res.body["full_workspace"] == true || !strings.Contains(res.raw, lanBase) {
		t.Fatalf("default LAN /pair/me = %s", res.raw)
	}

	// 2. Enable full_workspace via ControlHandler PATCH /v1/remote/devices/{id}.
	ctl := r.m.ControlHandler()
	srv := httptest.NewServer(bridge.New(nil, nil, nil, bridge.WithAPIToken("local-tok"),
		bridge.WithMount("/v1/remote", ctl), bridge.WithMount("/v1/remote/", ctl)))
	defer srv.Close()

	patchReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/v1/remote/devices/"+devID, strings.NewReader(`{"full_workspace":true}`))
	patchReq.Header.Set("Authorization", "Bearer local-tok")
	patchRes, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	patchRes.Body.Close()
	if patchRes.StatusCode != http.StatusOK {
		t.Fatalf("PATCH full_workspace status = %d", patchRes.StatusCode)
	}

	// 3. On LAN with FullWorkspace=true, /pair/me advertises "workspace" and workspace routes succeed.
	meLAN := call(lanBase, "GET", "/pair/me", nil)
	if meLAN.status != 200 || meLAN.body["full_workspace"] != true || !strings.Contains(meLAN.raw, `"workspace"`) {
		t.Fatalf("full-workspace LAN /pair/me = %s", meLAN.raw)
	}
	for _, tc := range []struct {
		m, p string
		b    any
	}{
		{"PUT", "/v1/projects/p1/files/content", map[string]string{"content": strings.Repeat("x", 1500<<10)}},
		{"POST", "/v1/projects/p1/terminals", map[string]string{"folder": "app"}},
		{"GET", "/v1/projects/p1/terminals/t1/events", nil},
		{"POST", "/v1/projects/p1/lsp/ts/sessions", nil},
		{"POST", "/v1/projects/p1/notes", map[string]string{"title": "n"}},
		{"PUT", "/v1/projects/p1/memory/a.md", map[string]string{"content": "hi"}},
		{"POST", "/v1/projects/p1/approvals/a1", map[string]string{"decision": "allow_always", "match": "npm test"}},
	} {
		if res := call(lanBase, tc.m, tc.p, tc.b); res.status != 200 {
			t.Errorf("LAN full-workspace %s %s = %d %s, want 200", tc.m, tc.p, res.status, res.raw)
		}
	}

	// 4. ClassDeny routes remain strictly forbidden even on LAN full-workspace.
	for _, tc := range []struct{ m, p string }{
		{"GET", "/v1/settings"},
		{"PUT", "/v1/settings"},
		{"GET", "/v1/remote"},
		{"GET", "/v1/projects/p1/secrets"},
		{"POST", "/v1/projects/p1/browser/proxy"},
		{"PATCH", "/v1/projects/p1"},
		{"POST", "/mcp/s1"},
	} {
		if res := call(lanBase, tc.m, tc.p, nil); res.status != 403 || res.code() != "remote_forbidden" {
			t.Errorf("LAN ClassDeny %s %s = %d %s", tc.m, tc.p, res.status, res.raw)
		}
	}

	// 5. Same token arriving over Tunnel NEVER receives workspace permissions or ClassWorkspace access.
	meTunnel := call(tunnelBase, "GET", "/pair/me", nil)
	if meTunnel.status != 200 || meTunnel.body["transport"] != "tunnel" || strings.Contains(meTunnel.raw, `"workspace"`) {
		t.Fatalf("tunnel /pair/me leaked workspace permission: %s", meTunnel.raw)
	}
	if res := call(tunnelBase, "PUT", "/v1/projects/p1/files/content", map[string]string{"content": "x"}); res.status != 403 || res.code() != "remote_forbidden" {
		t.Fatalf("tunnel allowed workspace file write: %d %s", res.status, res.raw)
	}
	if res := call(tunnelBase, "POST", "/v1/projects/p1/approvals/a1", map[string]string{"decision": "allow_always"}); res.status != 403 || res.code() != "remote_decision_forbidden" {
		t.Fatalf("tunnel allowed allow_always: %d %s", res.status, res.raw)
	}

	// 6. ReadOnly overrides FullWorkspace even on LAN.
	if err := r.m.SetReadOnly(devID, true); err != nil {
		t.Fatal(err)
	}
	if res := call(lanBase, "PUT", "/v1/projects/p1/files/content", map[string]string{"content": "x"}); res.status != 403 || res.code() != "remote_read_only" {
		t.Fatalf("read-only LAN file write = %d %s", res.status, res.raw)
	}
	if meRO := call(lanBase, "GET", "/pair/me", nil); strings.Contains(meRO.raw, `"workspace"`) {
		t.Fatalf("read-only /pair/me should not list workspace: %s", meRO.raw)
	}
}

func TestPrivatePeerCheckAndLANEnv(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:1234", "[::1]:555", "192.168.1.42:9000", "10.2.3.4:1", "172.16.0.9:42", "100.64.12.34:8795"} {
		if !isPrivateOrLocalPeer(addr) {
			t.Errorf("isPrivateOrLocalPeer(%q) = false, want true", addr)
		}
	}
	for _, addr := range []string{"8.8.8.8:443", "203.0.113.5:80", "198.51.100.9:123", "not-an-ip"} {
		if isPrivateOrLocalPeer(addr) {
			t.Errorf("isPrivateOrLocalPeer(%q) = true, want false", addr)
		}
	}

	var o Options
	if err := OptionsFromEnv(&o, func(k string) string {
		return map[string]string{EnvLANAddr: "0.0.0.0:8795", EnvMDNS: "0"}[k]
	}); err != nil {
		t.Fatal(err)
	}
	if o.LANAddr != "0.0.0.0:8795" || !o.DisableMDNS {
		t.Fatalf("OptionsFromEnv = %+v", o)
	}
	if err := OptionsFromEnv(&o, func(k string) string {
		return map[string]string{EnvLANAddr: "invalid"}[k]
	}); err == nil {
		t.Fatal("invalid HARNESS_REMOTE_LAN_ADDR accepted")
	}

	// HostID stays stable across store reopens once persisted.
	dir := t.TempDir()
	clk := newClock()
	s1, err := OpenStore(dir, time.Hour, time.Minute, clk.now)
	if err != nil {
		t.Fatal(err)
	}
	if err := s1.Acknowledge(); err != nil {
		t.Fatal(err)
	}
	s2, err := OpenStore(dir, time.Hour, time.Minute, clk.now)
	if err != nil {
		t.Fatal(err)
	}
	if s1.HostID() == "" || s1.HostID() != s2.HostID() {
		t.Fatalf("HostID mismatch across reopen: %q vs %q", s1.HostID(), s2.HostID())
	}

	urls := DiscoverLANURLs(&net.TCPAddr{IP: net.ParseIP("192.168.1.50"), Port: 8795}, "MacBook")
	if len(urls) != 2 || urls[0] != "http://192.168.1.50:8795" || urls[1] != "http://MacBook.local:8795" {
		t.Fatalf("DiscoverLANURLs = %v", urls)
	}
}
