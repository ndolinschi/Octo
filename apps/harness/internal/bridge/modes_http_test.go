package bridge_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestModesAndModsHTTPAndZipInstallRoundTrip(t *testing.T) {
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	llmSrv := httptest.NewServer(mockllm.New(0))
	defer llmSrv.Close()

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

	modesStore, err := modes.OpenStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client:      anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:    6,
		EventBus:    bus,
		Middleware:  pipe,
		Modes:       modesStore,
		PluginModes: mgr,
		PluginTools: mgr,
	})
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = orch.Shutdown(ctx)
	}()

	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.DefaultModels(), MaxDepth: 3, Access: projectstore.AccessFull})
	files := project.NewFiles(store, hub)
	h := bridge.New(svc, notes, files,
		bridge.WithLoopbackBind(true),
		bridge.WithExtensionsManager(mgr),
		bridge.WithModesStore(modesStore),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	)

	doJSON := func(method, path string, body any, remote bool) *httptest.ResponseRecorder {
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req := httptest.NewRequest(method, "http://127.0.0.1:8790"+path, rdr)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Host = "127.0.0.1:8790"
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if remote {
			req = req.WithContext(bridge.WithRemoteDevice(req.Context()))
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Create a local Mod via POST /v1/modes.
	spec := modes.ModeSpec{
		ID:           "docs-only",
		Name:         "Docs Only",
		Description:  "Edit markdown files only",
		BaseMode:     modes.ModePlan,
		SystemPrompt: "Only touch docs.",
		ToolPolicy: &modes.ToolPolicy{
			Allow: []modes.ToolPolicyEntry{{ToolKind: "write", Paths: []string{"*.md"}}},
		},
	}
	rec := doJSON(http.MethodPost, "/v1/modes", spec, false)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/modes = %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Export local mod as plugin .zip via GET /v1/modes/docs-only/export.
	rec = doJSON(http.MethodGet, "/v1/modes/docs-only/export", nil, false)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("export = %d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	exportedZip := append([]byte(nil), rec.Body.Bytes()...)

	// 3. Re-install exported .zip via POST /v1/extensions/install?enable=true.
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, err := mw.CreateFormFile("file", "docs-only.octo-plugin.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(exportedZip); err != nil {
		t.Fatal(err)
	}
	_ = mw.Close()
	instReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/v1/extensions/install?enable=true", &mpBuf)
	instReq.RemoteAddr = "127.0.0.1:54321"
	instReq.Host = "127.0.0.1:8790"
	instReq.Header.Set("Content-Type", mw.FormDataContentType())
	instRec := httptest.NewRecorder()
	h.ServeHTTP(instRec, instReq)
	if instRec.Code != http.StatusCreated {
		t.Fatalf("install exported mod zip = %d: %s", instRec.Code, instRec.Body.String())
	}

	// Verify GET /v1/modes lists both local mod and installed plugin mod.
	rec = doJSON(http.MethodGet, "/v1/modes", nil, false)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /v1/modes = %d", rec.Code)
	}
	var modesResp struct {
		Modes       []modes.LocalMod  `json:"modes"`
		PluginModes []modes.PluginMod `json:"pluginModes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &modesResp); err != nil {
		t.Fatal(err)
	}
	if len(modesResp.Modes) != 1 || len(modesResp.PluginModes) != 1 {
		t.Fatalf("expected 1 local and 1 plugin mode, got %+v", modesResp)
	}

	// 4. Create project with code_mode=false default, then toggle to true via PATCH.
	folder := t.TempDir()
	rec = doJSON(http.MethodPost, "/v1/projects", map[string]any{
		"name":    "p-modes",
		"folders": []map[string]string{{"path": folder}},
	}, false)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project = %d: %s", rec.Code, rec.Body.String())
	}
	var proj project.Project
	_ = json.Unmarshal(rec.Body.Bytes(), &proj)
	if proj.CodeMode {
		t.Fatal("expected code_mode default false")
	}
	rec = doJSON(http.MethodPatch, "/v1/projects/"+proj.ID, map[string]any{"code_mode": true}, false)
	if rec.Code != http.StatusOK {
		t.Fatalf("patch code_mode = %d: %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &proj)
	if !proj.CodeMode {
		t.Fatal("expected code_mode=true after patch")
	}

	// 5. Session mode endpoints: GET /modes, PUT /mode (bypass confirmation + remote check).
	rec = doJSON(http.MethodGet, "/v1/projects/"+proj.ID+"/modes", nil, false)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /projects/%s/modes = %d: %s", proj.ID, rec.Code, rec.Body.String())
	}
	rec = doJSON(http.MethodPut, "/v1/projects/"+proj.ID+"/mode", map[string]any{"mode": "bypass"}, false)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 unconfirmed bypass, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(http.MethodPut, "/v1/projects/"+proj.ID+"/mode", map[string]any{"mode": "bypass", "confirmed": true}, true)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 remote bypass, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = doJSON(http.MethodPut, "/v1/projects/"+proj.ID+"/mode", map[string]any{"mode": "bypass", "confirmed": true}, false)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 confirmed local bypass, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. POST /v1/extensions/{id}/error records frontend activation error and sets status="error".
	rec = doJSON(http.MethodPost, "/v1/extensions/local.mod.docs-only/error", map[string]any{
		"error":            "missing events:subscribe",
		"validationErrors": []string{"frontend requires events:subscribe"},
	}, false)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /extensions/.../error = %d: %s", rec.Code, rec.Body.String())
	}
	var errResp struct {
		Extension extensions.Record `json:"extension"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &errResp)
	if errResp.Extension.Status != extensions.StatusError || errResp.Extension.Enabled || len(errResp.Extension.ValidationErrors) != 1 {
		t.Fatalf("unexpected extension record after error report: %+v", errResp.Extension)
	}
}
