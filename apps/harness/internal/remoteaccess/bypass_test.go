package remoteaccess

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// liveRig is remote access in front of the real bridge, with the computer's own bridge beside it.
type liveRig struct {
	*rig
	store        *projectstore.Store
	svc          *project.Service
	modes        *modes.Store
	local        string
	tunnel, lan  string
	token, devID string
}

func newLiveRig(t *testing.T) *liveRig {
	t.Helper()
	llm := httptest.NewServer(mockllm.New(0))
	t.Cleanup(llm.Close)
	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ms, err := modes.OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	hub := events.NewHub()
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client: anthropicclient.New("k", llm.URL, ""), MaxTurns: 6, Modes: ms,
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = orch.Shutdown(ctx)
	})
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: 3, Access: projectstore.AccessFull})
	files := project.NewFiles(store, hub)
	local := httptest.NewServer(bridge.New(svc, notes, files, bridge.WithAPIToken("local-tok"), bridge.WithModesStore(ms)))
	t.Cleanup(local.Close)
	r := newRig(t, "", func(o *Options) {
		o.LANAddr = "127.0.0.1:0"
		o.DisableMDNS = true
		o.API = bridge.NewAPI(svc, notes, files, bridge.WithModesStore(ms))
		o.Subscribe = svc.Subscribe
	})
	st := r.on()
	lan, err := r.m.EnableLAN(true)
	if err != nil {
		t.Fatal(err)
	}
	tok, id := r.pair(true)
	return &liveRig{rig: r, store: store, svc: svc, modes: ms, local: local.URL,
		tunnel: "http://" + st.Listen, lan: lan.LAN.URLs[0], token: tok, devID: id}
}

func (l *liveRig) call(base, token, method, path string, body any) resp {
	l.t.Helper()
	var rd io.Reader
	if s, ok := body.(string); ok {
		rd = bytes.NewReader([]byte(s))
	} else if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, base+path, rd)
	if err != nil {
		l.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		l.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	out := resp{status: res.StatusCode, header: res.Header, raw: string(b)}
	_ = json.Unmarshal(b, &out.body)
	return out
}

func (l *liveRig) project(folder string) string {
	l.t.Helper()
	res := l.call(l.local, "local-tok", "POST", "/v1/projects", map[string]any{
		"name": "p", "access": "supervised", "folders": []map[string]string{{"path": folder, "label": "app"}},
	})
	id, _ := res.body["id"].(string)
	if id == "" {
		l.t.Fatalf("create project: %d %s", res.status, res.raw)
	}
	return id
}

// Bypass permissions, and a mode based on it, can be turned on only on the computer, whichever route names it.
func TestDeviceCannotTurnOnBypass(t *testing.T) {
	l := newLiveRig(t)
	pid := l.project(t.TempDir())
	custom, err := l.modes.Create(modes.ModeSpec{ID: "yolo", Name: "Yolo", BaseMode: modes.ModeBypass})
	if err != nil {
		t.Fatal(err)
	}
	p := "/v1/projects/" + pid
	res := l.call(l.local, "local-tok", "GET", p+"/sessions", nil)
	list, _ := res.body["sessions"].([]any)
	if len(list) == 0 {
		t.Fatalf("sessions: %d %s", res.status, res.raw)
	}
	sid, _ := list[0].(map[string]any)["id"].(string)
	s := p + "/sessions/" + sid

	// workspace marks a route a device reaches only with full workspace over the LAN.
	routes := []struct {
		method, path, field string
		workspace           bool
	}{
		{"POST", p + "/messages", "mode", false},
		{"POST", s + "/messages", "mode", false},
		{"POST", p + "/sessions", "mode", false},
		{"PATCH", s, "mode", true},
		{"PUT", p + "/mode", "mode", false},
		{"PUT", s + "/mode", "mode", false},
		{"POST", p + "/plans/x/approve", "next_mode", false},
		{"POST", "/v1/bots/b1/messages", "mode", false},
	}
	for _, full := range []bool{false, true} {
		if err := l.m.SetFullWorkspace(l.devID, full); err != nil {
			t.Fatal(err)
		}
		for _, base := range []string{l.tunnel, l.lan} {
			for _, rt := range routes {
				for _, mode := range []string{modes.ModeBypass, modes.PrefixLocalMod + custom.ID} {
					plain, _ := json.Marshal(map[string]any{rt.field: mode, "text": "[write:byp.txt]", "confirmed": true})
					// A null or a wrong type after the mode must not hide it.
					for _, body := range []string{string(plain), `{"` + rt.field + `":"` + mode + `","` + rt.field + `":null,"text":"x"}`} {
						want := "bypass_remote_denied"
						if rt.workspace && !(full && base == l.lan) {
							want = "remote_forbidden"
						}
						if got := l.call(base, l.token, rt.method, rt.path, body); got.status != 403 || got.code() != want {
							t.Errorf("full=%v %s %s %s %s = %d %s, want 403 %s", full, base, rt.method, rt.path, body, got.status, got.raw, want)
						}
					}
				}
			}
		}
	}
	// Nothing ran: the session has no message.
	if got := l.call(l.local, "local-tok", "GET", s+"/messages", nil); got.status != 200 || bytes.Contains([]byte(got.raw), []byte("byp.txt")) {
		t.Fatalf("messages after refusals: %d %s", got.status, got.raw)
	}
	// Other modes stay open to a device.
	if got := l.call(l.tunnel, l.token, "PUT", s+"/mode", map[string]any{"mode": "plan"}); got.status != 200 {
		t.Fatalf("device plan mode = %d %s", got.status, got.raw)
	}
	// The computer is unchanged.
	for _, rt := range routes[:6] {
		for _, mode := range []string{modes.ModeBypass, modes.PrefixLocalMod + custom.ID} {
			got := l.call(l.local, "local-tok", rt.method, rt.path, map[string]any{rt.field: mode, "text": "hi", "confirmed": true})
			// PATCH takes built-in modes only.
			if rt.method == "PATCH" && mode == modes.PrefixLocalMod+custom.ID {
				continue
			}
			if got.status >= 300 {
				t.Errorf("local %s %s %s = %d %s", rt.method, rt.path, mode, got.status, got.raw)
			}
		}
	}
}

// Autopilot goes on working by itself, so a device cannot turn it on either; the computer can.
func TestDeviceCannotTurnOnAutopilot(t *testing.T) {
	l := newLiveRig(t)
	pid := l.project(t.TempDir())
	p := "/v1/projects/" + pid
	list, _ := l.call(l.local, "local-tok", "GET", p+"/sessions", nil).body["sessions"].([]any)
	if len(list) == 0 {
		t.Fatal("no session")
	}
	sid, _ := list[0].(map[string]any)["id"].(string)
	s := p + "/sessions/" + sid
	if err := l.m.SetFullWorkspace(l.devID, true); err != nil {
		t.Fatal(err)
	}
	routes := []struct{ method, path, field string }{
		{"POST", p + "/messages", "mode"},
		{"POST", s + "/messages", "mode"},
		{"POST", p + "/sessions", "mode"},
		{"PUT", p + "/mode", "mode"},
		{"PUT", s + "/mode", "mode"},
		{"POST", p + "/plans/x/approve", "next_mode"},
		{"POST", "/v1/bots/b1/messages", "mode"},
	}
	for _, base := range []string{l.tunnel, l.lan} {
		for _, rt := range routes {
			for _, mode := range []string{modes.ModeAutopilot, " autopilot "} {
				got := l.call(base, l.token, rt.method, rt.path, map[string]any{rt.field: mode, "text": "[write:auto.txt]"})
				if got.status != 403 || got.code() != "autopilot_remote_denied" {
					t.Errorf("%s %s %s %q = %d %s", base, rt.method, rt.path, mode, got.status, got.raw)
				}
			}
		}
	}
	if got := l.call(l.lan, l.token, "PATCH", s, map[string]any{"mode": modes.ModeAutopilot}); got.status != 403 || got.code() != "autopilot_remote_denied" {
		t.Errorf("device PATCH = %d %s", got.status, got.raw)
	}
	if got := l.call(l.local, "local-tok", "GET", s+"/messages", nil); got.status != 200 || bytes.Contains([]byte(got.raw), []byte("auto.txt")) {
		t.Fatalf("messages after refusals: %d %s", got.status, got.raw)
	}
	if got := l.call(l.local, "local-tok", "PUT", s+"/mode", map[string]any{"mode": modes.ModeAutopilot}); got.status != 200 {
		t.Fatalf("local autopilot = %d %s", got.status, got.raw)
	}
	// Turned on at the computer, the session still takes a device's message.
	if got := l.call(l.tunnel, l.token, "POST", s+"/messages", map[string]any{"text": "hi"}); got.status >= 300 {
		t.Fatalf("device message to an Autopilot session = %d %s", got.status, got.raw)
	}
}
