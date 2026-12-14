package providers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/providers"
)

func TestOpenCodeProviderCatalogFallbackRecheckAndCheckIn(t *testing.T) {
	var authSeen string
	var status atomic.Int32
	status.Store(http.StatusOK)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models" {
			http.NotFound(w, r)
			return
		}
		hits.Add(1)
		authSeen = r.Header.Get("Authorization")
		code := int(status.Load())
		w.WriteHeader(code)
		if code == http.StatusOK {
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-coder","name":"Qwen3 Coder"},{"id":"gpt-5.2-codex","name":"GPT-5.2 Codex"}]}`))
		}
	}))
	defer srv.Close()

	st := providers.OpenCodeState{Ready: false, BaseURL: srv.URL, SDK: config.OpenCodeSDKAuto}
	svc := providers.New(providers.Options{
		Builtin:  func() (bool, string) { return false, config.NoBuiltinLoopMessage },
		OpenCode: func() providers.OpenCodeState { return st },
		Agents:   func() []plugins.Agent { return []plugins.Agent{{ID: "opencode", Label: "OpenCode", Available: true}} },
	})

	// 1. Distinct from ACP agent "opencode", starts not_connected without key.
	snap1 := svc.Snapshot()
	oc := byID(t, snap1, providers.IDOpenCodeAPI)
	acpOC := byID(t, snap1, "opencode")
	if oc.Kind != providers.KindAPI || oc.State != providers.StateNotConnected || acpOC.Kind != providers.KindAgent {
		t.Fatalf("opencode-api=%+v opencode-acp=%+v", oc, acpOC)
	}
	if len(oc.Models) < 2 || oc.Models[0].ID != "qwen3-coder" {
		t.Fatalf("live /models not fetched: %+v", oc.Models)
	}
	if u := svc.Check("opencode:qwen3-coder"); u == nil || u.Provider != providers.IDOpenCodeAPI {
		t.Fatalf("Check without key = %+v", u)
	}

	// 2. Enabling key makes opencode-api ready, increments connected, and suggests opencode:*.
	st.Ready = true
	st.APIKey = "oc-live-key"
	snap2 := svc.Snapshot()
	oc2 := byID(t, snap2, providers.IDOpenCodeAPI)
	if oc2.State != providers.StateReady || authSeen != "Bearer oc-live-key" {
		t.Fatalf("ready opencode = %+v auth=%q", oc2, authSeen)
	}
	if !strings.HasPrefix(snap2.Suggested.Orchestrator, "opencode:") || !strings.HasPrefix(snap2.Suggested.Fast, "opencode:") {
		t.Fatalf("suggested = %+v", snap2.Suggested)
	}
	if u := providers.CheckIn(snap2, "opencode:gpt-5.2-codex"); u != nil {
		t.Fatalf("CheckIn ready = %+v", u)
	}
	if u := providers.CheckIn(snap2, "opencode:"); u == nil {
		t.Fatal("expected error for empty opencode model")
	}

	// 3. Recheck with 401 flags StateError; restoring 200 clears it.
	status.Store(http.StatusUnauthorized)
	pErr, err := svc.Recheck(context.Background(), providers.IDOpenCodeAPI)
	if err != nil || pErr.State != providers.StateError || pErr.Problem == nil {
		t.Fatalf("recheck 401 = %+v err=%v", pErr, err)
	}
	status.Store(http.StatusOK)
	pOK, err := svc.Recheck(context.Background(), providers.IDOpenCodeAPI)
	if err != nil || pOK.State != providers.StateReady || pOK.Problem != nil {
		t.Fatalf("recheck 200 = %+v err=%v", pOK, err)
	}

	// 4. RefreshModels when upstream returns 500 falls back gracefully to catalog.
	status.Store(http.StatusInternalServerError)
	pRef, err := svc.RefreshModels(context.Background(), providers.IDOpenCodeAPI)
	if err != nil || pRef.State != providers.StateReady || pRef.ModelsError == "" || len(pRef.Models) == 0 {
		t.Fatalf("refresh 500 = %+v err=%v", pRef, err)
	}

	// 5. PassiveSnapshot does not trigger live network calls.
	beforeHits := hits.Load()
	_ = svc.PassiveSnapshot()
	if hits.Load() != beforeHits {
		t.Fatalf("PassiveSnapshot made %d requests", hits.Load()-beforeHits)
	}
}

func TestOpenCodeOfflineFallbackCatalogAndProbeBearer(t *testing.T) {
	var sawBearer, sawXKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawBearer = r.Header.Get("Authorization")
		sawXKey = r.Header.Get("x-api-key")
		if r.URL.Path == "/models" && sawBearer == "Bearer good" {
			_, _ = w.Write([]byte(`{"data":[]}`))
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()

	state, _ := providers.ProbeModelAPI(context.Background(), srv.URL, "good", "", providers.WithBearerAuth(), providers.WithModelsPath("/models"))
	if state != providers.ModelReachable || sawBearer != "Bearer good" || sawXKey != "" {
		t.Fatalf("bearer probe = %q bearer=%q xkey=%q", state, sawBearer, sawXKey)
	}
	state, _ = providers.ProbeModelAPI(context.Background(), srv.URL, "bad", "", providers.WithBearerAuth(), providers.WithModelsPath("/models"))
	if state != providers.ModelUnauthorized {
		t.Fatalf("bad bearer probe = %q, want unauthorized", state)
	}

	// Closed server falls back to defaultOpenCodeCatalogue without failing.
	srv.Close()
	svc := providers.New(providers.Options{
		OpenCode: func() providers.OpenCodeState {
			return providers.OpenCodeState{Ready: true, BaseURL: srv.URL, APIKey: "k"}
		},
	})
	oc := byID(t, svc.Snapshot(), providers.IDOpenCodeAPI)
	if oc.State != providers.StateReady || len(oc.Models) == 0 || !slices.ContainsFunc(oc.Models, func(m providers.Model) bool { return m.ID == "claude-sonnet-4-5" }) {
		t.Fatalf("offline fallback = %+v", oc)
	}
}
