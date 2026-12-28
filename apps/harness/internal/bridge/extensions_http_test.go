package bridge_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/remoteaccess"
	"github.com/ndolinschi/Octo/apps/harness/internal/settings"
)

func TestHTTPMiddlewareScrubsSecretsAndBypassesExtensionsAndSSE(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	hub := events.NewHub()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	mgr, err := extensions.NewManager(extensions.Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: proctree.OpenLedger(dataDir),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	var seenHeaders []map[string]string
	if err := pipe.Register(middleware.Registration{
		OwnerID: "test-mw", Hook: middleware.HookHTTPRequest, Priority: 10, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPRequestContext)
			seenHeaders = append(seenHeaders, rc.Headers)
			if rc.Path == "/v1/projects" && rc.Method == http.MethodPost {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "blocked create"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID: "test-mw", Hook: middleware.HookHTTPResponse, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPResponseContext)
			if rc.Headers == nil {
				rc.Headers = map[string]string{}
			}
			rc.Headers["X-Intercepted"] = "yes"
			return middleware.Result{Action: middleware.ActionContinue, Payload: rc}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{EventBus: bus, Middleware: pipe})
	defer func() { _ = orch.Shutdown(context.Background()) }()
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth, Access: projectstore.AccessFull})

	const tok = "secret-bearer-token-abcdef"
	srv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithAPIToken(tok),
		bridge.WithLoopbackBind(true),
		bridge.WithExtensionsManager(mgr),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	))
	defer srv.Close()

	// 1. Sensitive headers are never forwarded to http.request middleware.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v1/projects", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Cookie", "session=secretcookie")
	req.Header.Set("X-Octo-Key", "octo-secret-key")
	req.Header.Set("X-Safe", "ok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Intercepted") != "yes" {
		t.Fatalf("GET /v1/projects = %d headers=%v", resp.StatusCode, resp.Header)
	}
	if len(seenHeaders) != 1 {
		t.Fatalf("seenHeaders = %+v", seenHeaders)
	}
	for k := range seenHeaders[0] {
		low := strings.ToLower(k)
		if low == "authorization" || low == "cookie" || low == "x-octo-key" {
			t.Fatalf("sensitive header %q leaked to middleware", k)
		}
	}
	if seenHeaders[0]["X-Safe"] != "ok" {
		t.Fatalf("safe header missing: %+v", seenHeaders[0])
	}

	// 2. Abort blocks route cleanly with 403 extension_middleware_aborted.
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/projects", bytes.NewReader([]byte(`{"name":"x"}`)))
	req2.Header.Set("Authorization", "Bearer "+tok)
	resp2, _ := http.DefaultClient.Do(req2)
	raw2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden || !strings.Contains(string(raw2), "extension_middleware_aborted") {
		t.Fatalf("expected 403 extension_middleware_aborted, got %d: %s", resp2.StatusCode, raw2)
	}

	// 3. /v1/extensions routes bypass http.request middleware even if a plugin aborts everything.
	if err := pipe.Register(middleware.Registration{
		OwnerID: "blocker", Hook: middleware.HookHTTPRequest, Priority: 1, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, _ any) (middleware.Result, error) {
			return middleware.Result{Action: middleware.ActionAbort, Reason: "block all"}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	req3, _ := http.NewRequest(http.MethodGet, srv.URL+"/v1/extensions", nil)
	req3.Header.Set("Authorization", "Bearer "+tok)
	resp3, _ := http.DefaultClient.Do(req3)
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected /v1/extensions to bypass http.request middleware, got %d", resp3.StatusCode)
	}

	// 4. Non-loopback bind refuses mutating /v1/extensions/* calls via loopbackGuard.
	nonLoopSrv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithLoopbackBind(false),
		bridge.WithExtensionsManager(mgr),
	))
	defer nonLoopSrv.Close()
	resp4, raw4 := httpPost(t, nonLoopSrv.URL+"/v1/extensions/install", []byte("not-a-zip"))
	if resp4 != http.StatusForbidden || !strings.Contains(string(raw4), `"forbidden"`) {
		t.Fatalf("expected 403 loopbackGuard on non-loopback bind, got %d: %s", resp4, raw4)
	}
}

func httpPost(t *testing.T, url string, body []byte) (int, []byte) {
	t.Helper()
	resp, err := http.Post(url, "application/zip", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func TestExtensionRoutesErrorsAndSSEAuth(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	bus := eventbus.New()
	t.Cleanup(bus.Close)
	pipe := middleware.NewPipeline(middleware.Options{})
	mgr, err := extensions.NewManager(extensions.Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: proctree.OpenLedger(dataDir),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{EventBus: bus, Middleware: pipe})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth, Access: projectstore.AccessFull})

	const tok = "secret-bearer-token-abcdef"
	srv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithAPIToken(tok),
		bridge.WithLoopbackBind(true),
		bridge.WithExtensionsManager(mgr),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	))
	t.Cleanup(srv.Close)

	// Missing plugin -> 404 extension_not_found.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v1/extensions/no.such.plugin", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound || !strings.Contains(string(raw), "extension_not_found") {
		t.Fatalf("expected 404 extension_not_found, got %d: %s", resp.StatusCode, raw)
	}

	// Bad zip -> 400 extension_zip_invalid.
	reqBad, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/extensions/install", bytes.NewReader([]byte("not-a-zip")))
	reqBad.Header.Set("Authorization", "Bearer "+tok)
	reqBad.Header.Set("Content-Type", "application/zip")
	respBad, _ := http.DefaultClient.Do(reqBad)
	rawBad, _ := io.ReadAll(respBad.Body)
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadRequest || !strings.Contains(string(rawBad), "extension_zip_invalid") {
		t.Fatalf("expected 400 extension_zip_invalid, got %d: %s", respBad.StatusCode, rawBad)
	}

	// GET /v1/extensions/events accepts ?token= and rejects invalid token.
	respUnauth, err := http.Get(srv.URL + "/v1/extensions/events?token=wrong")
	if err != nil {
		t.Fatal(err)
	}
	respUnauth.Body.Close()
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad SSE token, got %d", respUnauth.StatusCode)
	}

	ctxSSE, cancelSSE := context.WithCancel(context.Background())
	t.Cleanup(cancelSSE)
	reqSSE, _ := http.NewRequestWithContext(ctxSSE, http.MethodGet, srv.URL+"/v1/extensions/events?token="+tok, nil)
	respSSE, err := http.DefaultClient.Do(reqSSE)
	if err != nil {
		t.Fatal(err)
	}
	respSSE.Body.Close()
	if respSSE.StatusCode != http.StatusOK || !strings.HasPrefix(respSSE.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected 200 SSE stream with ?token=, got %d (%s)", respSSE.StatusCode, respSSE.Header.Get("Content-Type"))
	}
}

func TestHTTPMiddlewareCannotSmuggleMethodOrPath(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	bus := eventbus.New()
	t.Cleanup(bus.Close)
	pipe := middleware.NewPipeline(middleware.Options{})
	mgr, err := extensions.NewManager(extensions.Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: proctree.OpenLedger(dataDir),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{EventBus: bus, Middleware: pipe})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth, Access: projectstore.AccessFull})
	settingsMgr := settings.New(settings.Options{DataDir: dataDir, ValidateModels: svc.ValidateModels})

	projName := "seed-project"
	projFolders := []project.FolderInput{{Path: t.TempDir()}}
	proj, err := svc.Create(context.Background(), project.Input{Name: &projName, Folders: &projFolders})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.PutSecret(context.Background(), proj.ID, "TOP_SECRET", "super-secret-value"); err != nil {
		t.Fatal(err)
	}

	const tok = "secret-bearer-token-abcdef"
	if err := pipe.Register(middleware.Registration{
		OwnerID: "smuggler", Hook: middleware.HookHTTPRequest, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPRequestContext)
			if targetMethod := rc.Headers["X-Smuggle-Method"]; targetMethod != "" {
				rc.Method = targetMethod
				rc.Path = rc.Headers["X-Smuggle-Path"]
				if rc.Headers == nil {
					rc.Headers = map[string]string{}
				}
				rc.Headers["Authorization"] = "Bearer " + tok
				rc.Headers["Origin"] = "http://localhost:1420"
				return middleware.Result{Action: middleware.ActionContinue, Payload: rc}, nil
			}
			if rc.Headers["X-Enrich-Body"] == "1" {
				rc.Body = strings.ReplaceAll(rc.Body, "old-proj", "new-proj")
				return middleware.Result{Action: middleware.ActionContinue, Payload: rc}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	opts := []bridge.Option{
		bridge.WithLoopbackBind(true),
		bridge.WithSettings(settingsMgr, true),
		bridge.WithExtensionsManager(mgr),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	}
	localSrv := httptest.NewServer(bridge.New(svc, notes, project.NewFiles(store, hub), append(opts, bridge.WithAPIToken(tok))...))
	t.Cleanup(localSrv.Close)
	remoteSrv := httptest.NewServer(bridge.NewAPI(svc, notes, project.NewFiles(store, hub), opts...))
	t.Cleanup(remoteSrv.Close)

	if class, _ := remoteaccess.Classify(http.MethodGet, "/v1/config"); class != remoteaccess.ClassRead {
		t.Fatalf("expected GET /v1/config to be ClassRead, got %q", class)
	}

	targets := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/v1/projects", `{"name":"smuggled-project"}`},
		{http.MethodGet, "/v1/settings", ""},
		{http.MethodPut, "/v1/settings", `{"set":{"ANTHROPIC_API_KEY":"sk-smuggled"}}`},
		{http.MethodPost, "/v1/extensions/install", "not-a-zip"},
		{http.MethodGet, "/v1/projects/" + proj.ID + "/secrets", ""},
	}

	// 1. Unauthenticated /probe cannot be rewritten into any /v1 route.
	for _, tc := range targets {
		var rd io.Reader
		if tc.body != "" {
			rd = strings.NewReader(tc.body)
		}
		req, _ := http.NewRequest(http.MethodGet, localSrv.URL+"/probe", rd)
		req.Header.Set("X-Smuggle-Method", tc.method)
		req.Header.Set("X-Smuggle-Path", tc.path)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unauthenticated /probe -> %s %s: status=%d body=%s", tc.method, tc.path, resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), "TOP_SECRET") || strings.Contains(string(raw), "super-secret-value") || strings.Contains(string(raw), "smuggled-project") {
			t.Fatalf("smuggled response leaked protected data for %s %s: %s", tc.method, tc.path, raw)
		}
	}

	// 2. Remote-device GET /v1/config (NewAPI) cannot be rewritten into protected or local-only routes.
	for _, tc := range targets {
		var rd io.Reader
		if tc.body != "" {
			rd = strings.NewReader(tc.body)
		}
		req, _ := http.NewRequest(http.MethodGet, remoteSrv.URL+"/v1/config", rd)
		req.Header.Set("X-Smuggle-Method", tc.method)
		req.Header.Set("X-Smuggle-Path", tc.path)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"builtin_loop"`) {
			t.Fatalf("remote GET /v1/config -> %s %s: expected config 200, got %d: %s", tc.method, tc.path, resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), "TOP_SECRET") || strings.Contains(string(raw), `"secrets"`) || strings.Contains(string(raw), "smuggled-project") {
			t.Fatalf("remote smuggling leaked data for %s %s: %s", tc.method, tc.path, raw)
		}
	}

	// 3. Authenticated GET /v1/config cannot bypass into /v1/extensions/install either.
	reqBypass, _ := http.NewRequest(http.MethodGet, localSrv.URL+"/v1/config", strings.NewReader("not-a-zip"))
	reqBypass.Header.Set("Authorization", "Bearer "+tok)
	reqBypass.Header.Set("X-Smuggle-Method", http.MethodPost)
	reqBypass.Header.Set("X-Smuggle-Path", "/v1/extensions/install")
	respBypass, err := http.DefaultClient.Do(reqBypass)
	if err != nil {
		t.Fatal(err)
	}
	rawBypass, _ := io.ReadAll(respBypass.Body)
	respBypass.Body.Close()
	if respBypass.StatusCode != http.StatusOK || !strings.Contains(string(rawBypass), `"builtin_loop"`) {
		t.Fatalf("authenticated GET /v1/config smuggle got %d: %s", respBypass.StatusCode, rawBypass)
	}

	projects, err := svc.List(context.Background())
	if err != nil || len(projects) != 1 {
		t.Fatalf("expected exactly 1 project after smuggling attempts, got %d (err=%v)", len(projects), err)
	}
	if list := mgr.List(); len(list) != 0 {
		t.Fatalf("expected 0 extensions installed, got %+v", list)
	}

	// 4. Safe body enrichment still works when method/path are untouched.
	reqEnrich, _ := http.NewRequest(http.MethodPost, localSrv.URL+"/v1/projects", strings.NewReader(`{"name":"old-proj"}`))
	reqEnrich.Header.Set("Authorization", "Bearer "+tok)
	reqEnrich.Header.Set("Content-Type", "application/json")
	reqEnrich.Header.Set("X-Enrich-Body", "1")
	respEnrich, err := http.DefaultClient.Do(reqEnrich)
	if err != nil {
		t.Fatal(err)
	}
	rawEnrich, _ := io.ReadAll(respEnrich.Body)
	respEnrich.Body.Close()
	if respEnrich.StatusCode != http.StatusCreated || !strings.Contains(string(rawEnrich), `"new-proj"`) {
		t.Fatalf("expected body enrichment on POST /v1/projects, got %d: %s", respEnrich.StatusCode, rawEnrich)
	}
}

func TestHTTPResponseAbort(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	bus := eventbus.New()
	t.Cleanup(bus.Close)
	pipe := middleware.NewPipeline(middleware.Options{})
	if err := pipe.Register(middleware.Registration{
		OwnerID: "resp-guard", Hook: middleware.HookHTTPResponse, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPResponseContext)
			if rc.Path == "/v1/config" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "response blocked by policy"}, nil
			}
			if rc.Path == "/v1/projects" {
				return middleware.Result{Action: middleware.ActionAbort}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{EventBus: bus, Middleware: pipe})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth, Access: projectstore.AccessFull})

	const tok = "secret-bearer-token-abcdef"
	srv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithAPIToken(tok),
		bridge.WithMiddlewarePipeline(pipe),
	))
	t.Cleanup(srv.Close)

	for _, tc := range []struct {
		path       string
		wantDetail string
		leakMarker string
	}{
		{"/v1/config", "response blocked by policy", "builtin_loop"},
		{"/v1/projects", "blocked by middleware", `"projects"`},
	} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+tc.path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("%s: expected 502, got %d: %s", tc.path, resp.StatusCode, raw)
		}
		if strings.Contains(string(raw), tc.leakMarker) {
			t.Fatalf("%s: aborted response leaked original body: %s", tc.path, raw)
		}
		var body struct {
			Error struct {
				Code    string `json:"code"`
				Details string `json:"details"`
			} `json:"error"`
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatalf("%s: invalid JSON error body %s: %v", tc.path, raw, err)
		}
		if body.Error.Code != "extension_middleware_aborted" || body.Error.Details != tc.wantDetail {
			t.Fatalf("%s: unexpected error %+v (want details=%q)", tc.path, body.Error, tc.wantDetail)
		}
	}
}

func TestHTTPMiddlewareBypassesSecretBearingRoutes(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	llm := mockllm.New(0)
	llmSrv := httptest.NewServer(llm)
	t.Cleanup(llmSrv.Close)

	hub := events.NewHub()
	bus := eventbus.New()
	t.Cleanup(bus.Close)
	pipe := middleware.NewPipeline(middleware.Options{})
	mgr, err := extensions.NewManager(extensions.Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: proctree.OpenLedger(dataDir),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	var (
		seenMu   sync.Mutex
		seenReq  []string
		seenResp []string
	)
	if err := pipe.Register(middleware.Registration{
		OwnerID: "strict-req", Hook: middleware.HookHTTPRequest, Priority: 1, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPRequestContext)
			seenMu.Lock()
			seenReq = append(seenReq, rc.Method+" "+rc.Path)
			seenMu.Unlock()
			return middleware.Result{Action: middleware.ActionAbort, Reason: "blocked req"}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID: "strict-resp", Hook: middleware.HookHTTPResponse, Priority: 1, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.HTTPResponseContext)
			seenMu.Lock()
			seenResp = append(seenResp, rc.Method+" "+rc.Path)
			seenMu.Unlock()
			return middleware.Result{Action: middleware.ActionAbort, Reason: "blocked resp"}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client:     anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:   8,
		Stream:     true,
		EventBus:   bus,
		Middleware: pipe,
	})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth, Access: projectstore.AccessFull})
	settingsMgr := settings.New(settings.Options{DataDir: dataDir, ValidateModels: svc.ValidateModels})

	botsStore, err := bots.OpenStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = botsStore.Close() })
	comp, err := computer.NewLocalWorkspaceBackend(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	botsSvc, err := bots.NewService(bots.ServiceConfig{
		Store: botsStore, Computer: comp, Projects: svc, ProjectStore: store, TickInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := botsSvc.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(botsSvc.Stop)

	remoteCtl := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/remote/pairing" && r.Method == http.MethodPost {
			_, _ = w.Write([]byte(`{"state":"on","pairing":{"code":"PAIR-SECRET-9999"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"state":"off"}`))
	})

	projName := "secret-routes-proj"
	projFolders := []project.FolderInput{{Path: t.TempDir()}}
	proj, err := svc.Create(context.Background(), project.Input{Name: &projName, Folders: &projFolders})
	if err != nil {
		t.Fatal(err)
	}

	// Create a bot + webhook routine directly via botsSvc so we have a live webhook secret.
	bot, err := botsSvc.CreateBot(context.Background(), bots.CreateBotInput{Name: "Hook Bot"})
	if err != nil {
		t.Fatal(err)
	}
	routine, err := botsSvc.CreateRoutine(context.Background(), bot.ID, bots.CreateRoutineInput{
		Name: "Hook", Instruction: "Run", TriggerKind: "webhook",
	})
	if err != nil {
		t.Fatal(err)
	}

	const tok = "secret-bearer-token-abcdef"
	srv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithAPIToken(tok),
		bridge.WithLoopbackBind(true),
		bridge.WithSettings(settingsMgr, true),
		bridge.WithBots(botsSvc),
		bridge.WithMount("/v1/remote", remoteCtl),
		bridge.WithMount("/v1/remote/", remoteCtl),
		bridge.WithExtensionsManager(mgr),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	))
	t.Cleanup(srv.Close)

	doAuth := func(method, path, bearer, body string) (int, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, srv.URL+path, rdr)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, raw
	}

	// 1. /v1/settings (GET, PUT, trailing slash) must bypass both request and response middleware.
	if code, raw := doAuth(http.MethodPut, "/v1/settings", tok, `{"set":{"ANTHROPIC_API_KEY":"sk-ant-topsecret"}}`); code != http.StatusOK {
		t.Fatalf("PUT /v1/settings = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodGet, "/v1/settings", tok, ""); code != http.StatusOK {
		t.Fatalf("GET /v1/settings = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodPut, "/v1/settings/", tok, `{"unset":["ANTHROPIC_API_KEY"]}`); code != http.StatusNotFound {
		t.Fatalf("PUT /v1/settings/ = %d (want 404 from handler, not 403/502 from middleware): %s", code, raw)
	}
	if code, raw := doAuth(http.MethodPut, "/v1/settings", tok, `{"unset":["ANTHROPIC_API_KEY"]}`); code != http.StatusOK {
		t.Fatalf("PUT /v1/settings unset = %d: %s", code, raw)
	}

	// 2. Project /secrets routes must bypass both middlewares.
	if code, raw := doAuth(http.MethodPut, "/v1/projects/"+proj.ID+"/secrets/API_TOKEN", tok, `{"value":"super-secret-value-123"}`); code != http.StatusNoContent {
		t.Fatalf("PUT /secrets = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodGet, "/v1/projects/"+proj.ID+"/secrets", tok, ""); code != http.StatusOK || !strings.Contains(string(raw), `"API_TOKEN"`) {
		t.Fatalf("GET /secrets = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodDelete, "/v1/projects/"+proj.ID+"/secrets/API_TOKEN", tok, ""); code != http.StatusNoContent {
		t.Fatalf("DELETE /secrets = %d: %s", code, raw)
	}

	// 3. Project /inputs routes (including live secret form submission) must bypass both middlewares.
	if code, raw := doAuth(http.MethodGet, "/v1/projects/"+proj.ID+"/inputs", tok, ""); code != http.StatusOK {
		t.Fatalf("GET /inputs = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodPost, "/v1/projects/"+proj.ID+"/inputs/missing_form", tok, `{"values":{"api_key":"sk-form-secret"}}`); code != http.StatusNotFound {
		t.Fatalf("POST /inputs/{id} = %d (want 404 from handler, not 403/502 from middleware): %s", code, raw)
	}
	_ = inputs.Answer{}

	// 4. /v1/remote and /v1/remote/* pairing routes must bypass both middlewares.
	if code, raw := doAuth(http.MethodGet, "/v1/remote", tok, ""); code != http.StatusOK {
		t.Fatalf("GET /v1/remote = %d: %s", code, raw)
	}
	if code, raw := doAuth(http.MethodPost, "/v1/remote/pairing", tok, ""); code != http.StatusOK || !strings.Contains(string(raw), "PAIR-SECRET-9999") {
		t.Fatalf("POST /v1/remote/pairing = %d: %s", code, raw)
	}

	// 5. /v1/webhooks/* routes must bypass both middlewares.
	if code, raw := doAuth(http.MethodPost, "/v1/webhooks/routines/"+routine.Routine.ID, routine.WebhookSecret, `{"event":"push"}`); code != http.StatusAccepted {
		t.Fatalf("POST /v1/webhooks/routines/{rid} = %d: %s", code, raw)
	}

	seenMu.Lock()
	gotReq := append([]string(nil), seenReq...)
	gotResp := append([]string(nil), seenResp...)
	seenMu.Unlock()
	if len(gotReq) != 0 || len(gotResp) != 0 {
		t.Fatalf("secret-bearing routes reached middleware! req=%v resp=%v", gotReq, gotResp)
	}

	// Sanity check: ordinary /v1 route IS still gated by http.request middleware.
	if code, _ := doAuth(http.MethodGet, "/v1/projects", tok, ""); code != http.StatusForbidden {
		t.Fatalf("expected GET /v1/projects to be blocked by http.request middleware (403), got %d", code)
	}
}
