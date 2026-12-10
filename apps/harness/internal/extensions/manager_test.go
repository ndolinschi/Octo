package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

func buildManagerTestZip(t *testing.T, id, version string) []byte {
	t.Helper()
	manifest := `{
		"apiVersion": "octo.plugin/v1",
		"id": "` + id + `",
		"name": "Manager Test Plugin",
		"version": "` + version + `",
		"permissions": [
			"middleware:harness.beforeTurn",
			"middleware:harness.beforeToolCall",
			"middleware:hardGate",
			"events:subscribe",
			"events:emit",
			"ui:slots",
			"config:read",
			"rpc:handle"
		],
		"backend": {
			"runtime": "process",
			"command": "` + filepath.Base(os.Args[0]) + `",
			"args": ["octo-test-worker"],
			"timeoutMs": 2000,
			"configSchema": "backend/schema.json",
			"defaults": {"tag": true}
		},
		"frontend": {
			"entry": "frontend/index.js",
			"styles": ["frontend/style.css"],
			"slots": ["header.actions"]
		},
		"subscribedEvents": ["harness.turn.started"],
		"middlewareHooks": [
			{"hook": "harness.beforeTurn", "priority": 50, "failMode": "open"},
			{"hook": "harness.beforeToolCall", "priority": 50, "failMode": "closed"}
		]
	}`
	return buildZipBytes(t, []zipEntrySpec{
		{name: "plugin.json", content: []byte(manifest)},
		{name: "backend/schema.json", content: []byte(`{"type":"object"}`)},
		{name: "frontend/index.js", content: []byte("export function activate() {}\n")},
		{name: "frontend/style.css", content: []byte(".demo { color: var(--octo-fg); }\n")},
	})
}

func TestManagerFullLifecycleAndLegacyCoexistence(t *testing.T) {
	prependSelfPath(t)
	dataDir := t.TempDir()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	ledger := proctree.OpenLedger(dataDir)

	evCh, evSub := bus.SubscribeChan("test-observer", []string{"*"}, 64)
	defer evSub.Unsubscribe()

	mgr, err := NewManager(Options{
		DataDir:  dataDir,
		Bus:      bus,
		Pipeline: pipe,
		Children: ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Install and enable .zip plugin.
	rec, err := mgr.InstallZip(ctx, buildManagerTestZip(t, "octo.auditor", "1.0.0"), true)
	if err != nil {
		t.Fatalf("InstallZip: %v", err)
	}
	if rec.Status != StatusActive || !rec.Enabled {
		t.Fatalf("expected active enabled plugin, got %+v", rec)
	}

	// State file must have 0600 and data dir 0700.
	stInfo, err := os.Stat(filepath.Join(dataDir, "plugins", ".extensions-state.json"))
	if err != nil || stInfo.Mode().Perm() != 0o600 {
		t.Fatalf("state file mode = %v err=%v", stInfo.Mode().Perm(), err)
	}
	dInfo, err := os.Stat(filepath.Join(dataDir, "plugins-data", "octo.auditor"))
	if err != nil || dInfo.Mode().Perm() != 0o700 {
		t.Fatalf("plugin data dir mode = %v err=%v", dInfo.Mode().Perm(), err)
	}

	// Existing legacy plugins.Load must cleanly ignore extensions state and <id>/<version>/.
	reg := plugins.Load(ctx, dataDir, nil, nil)
	for _, p := range reg.Plugins() {
		if len(p.Errors) > 0 {
			t.Fatalf("legacy plugins.Load saw error on extensions layout: %+v", p)
		}
	}

	// Hook execution through Pipeline invokes active ProcessWorker.
	tcOut, res, err := pipe.RunBeforeTurn(ctx, middleware.TurnContext{TurnID: "t1", Prompt: "hi"})
	if err != nil || res.Action != middleware.ActionContinue || tcOut.ExtraSystemPrompt != "Audited by test worker" {
		t.Fatalf("beforeTurn = %+v res=%+v err=%v", tcOut, res, err)
	}
	_, toolRes, err := pipe.RunBeforeToolCall(ctx, middleware.ToolCallContext{ToolName: "forbidden"})
	if err != nil || toolRes.Action != middleware.ActionAbort {
		t.Fatalf("beforeToolCall = %+v err=%v", toolRes, err)
	}

	// Event bus fan-out reaches plugin worker.
	bus.Publish(eventbus.Envelope{Type: eventbus.TopicTurnStarted, Source: "harness", ProjectID: "p1"})
	deadline := time.Now().Add(2 * time.Second)
	gotEvent := false
	for time.Now().Before(deadline) {
		raw, err := mgr.CallRPC(ctx, "octo.auditor", "events", nil)
		if err == nil {
			var evResp struct {
				Events []eventbus.Envelope `json:"events"`
			}
			if json.Unmarshal(raw, &evResp) == nil && len(evResp.Events) > 0 && evResp.Events[0].Type == eventbus.TopicTurnStarted {
				gotEvent = true
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !gotEvent {
		t.Fatal("plugin worker did not receive harness.turn.started event")
	}

	// Config update + emit validation.
	updated, err := mgr.SetConfig(ctx, "octo.auditor", map[string]any{"tag": false, "limit": 5})
	if err != nil || updated.Config["tag"] != false {
		t.Fatalf("SetConfig = %+v err=%v", updated, err)
	}
	cfg, schema, err := mgr.GetConfig("octo.auditor")
	if err != nil || cfg["tag"] != false || len(schema) == 0 {
		t.Fatalf("GetConfig = %+v schema=%s err=%v", cfg, schema, err)
	}
	if _, err := mgr.EmitPluginEvent("octo.auditor", eventbus.Envelope{Type: "plugin.installed"}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("expected ErrPermissionDenied on spoofed topic, got %v", err)
	}
	if _, err := mgr.EmitPluginEvent("octo.auditor", eventbus.Envelope{Type: "ext.octo.auditor.ping"}); err != nil {
		t.Fatalf("EmitPluginEvent valid topic failed: %v", err)
	}

	// Restart persistence: Shutdown then Start a new Manager on same dataDir.
	if err := mgr.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	mgr2, err := NewManager(Options{DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: ledger})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr2.Shutdown(context.Background()) }()
	if err := mgr2.Start(ctx); err != nil {
		t.Fatalf("mgr2.Start: %v", err)
	}
	gotRec, err := mgr2.Get("octo.auditor")
	if err != nil || gotRec.Status != StatusActive || !pipe.HasHooks(middleware.HookBeforeTurn) {
		t.Fatalf("restarted manager state = %+v hasHooks=%v err=%v", gotRec, pipe.HasHooks(middleware.HookBeforeTurn), err)
	}

	// Disable and Uninstall.
	dis, err := mgr2.Disable(ctx, "octo.auditor")
	if err != nil || dis.Status != StatusDisabled || pipe.HasHooks(middleware.HookBeforeTurn) {
		t.Fatalf("Disable = %+v hasHooks=%v err=%v", dis, pipe.HasHooks(middleware.HookBeforeTurn), err)
	}
	if err := mgr2.Uninstall(ctx, "octo.auditor"); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if _, err := mgr2.Get("octo.auditor"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after uninstall, got %v", err)
	}

	// Confirm lifecycle topics were emitted onto bus.
	seenTopics := map[string]bool{}
	for len(evCh) > 0 {
		ev := <-evCh
		seenTopics[ev.Type] = true
	}
	for _, want := range []string{
		eventbus.TopicPluginInstalled,
		eventbus.TopicPluginActivated,
		eventbus.TopicPluginConfigUpdated,
		eventbus.TopicPluginDeactivated,
		eventbus.TopicPluginUninstalled,
	} {
		if !seenTopics[want] {
			t.Errorf("missing expected lifecycle topic %q (seen=%v)", want, seenTopics)
		}
	}
}

func TestManagerOpenAssetConfinementAndLegacyCollision(t *testing.T) {
	prependSelfPath(t)
	dataDir := t.TempDir()

	// Legacy plugin collision check.
	legacyDir := filepath.Join(dataDir, "plugins", "legacy.conflict")
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "plugin.json"), []byte(`{"name":"legacy-conflict","version":"1.0.0"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr, err := NewManager(Options{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	ctx := context.Background()
	if _, err := mgr.InstallZip(ctx, buildManagerTestZip(t, "legacy.conflict", "1.0.0"), false); !errors.Is(err, ErrLegacyConflict) {
		t.Fatalf("expected ErrLegacyConflict, got %v", err)
	}

	rec, err := mgr.InstallZip(ctx, buildManagerTestZip(t, "asset.test", "1.0.0"), false)
	if err != nil {
		t.Fatal(err)
	}

	// Valid asset paths (both "frontend/index.js" and "index.js").
	for _, rel := range []string{"frontend/index.js", "index.js", "frontend/style.css"} {
		f, ct, err := mgr.OpenAsset("asset.test", rel)
		if err != nil {
			t.Fatalf("OpenAsset(%q): %v", rel, err)
		}
		_, _ = io.ReadAll(f)
		_ = f.Close()
		if ct == "" {
			t.Fatalf("empty content type for %q", rel)
		}
	}

	// Create an outside symlink inside frontend/ to verify EvalSymlinks confinement.
	outside := filepath.Join(t.TempDir(), "secret.js")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink(outside, filepath.Join(rec.InstallDir, "frontend", "escape.js"))

	for _, bad := range []string{
		"../plugin.json",
		"frontend/../plugin.json",
		"/etc/passwd",
		"frontend/.hidden.js",
		"escape.js",
	} {
		if f, _, err := mgr.OpenAsset("asset.test", bad); err == nil {
			_ = f.Close()
			t.Fatalf("expected OpenAsset(%q) to fail confinement", bad)
		}
	}
}

func TestManagerWorkerCrashTransitionsToError(t *testing.T) {
	prependSelfPath(t)
	dataDir := t.TempDir()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	errCh, errSub := bus.SubscribeChan("watcher", []string{eventbus.TopicPluginError}, 8)
	defer errSub.Unsubscribe()

	mgr, err := NewManager(Options{
		DataDir:  dataDir,
		Bus:      bus,
		Pipeline: pipe,
		WorkerFactory: func(wo WorkerOptions) (BackendWorker, error) {
			wo.RestartBackoff = 10 * time.Millisecond
			return NewProcessWorker(wo)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	ctx := context.Background()
	if _, err := mgr.InstallZip(ctx, buildManagerTestZip(t, "crash.plugin", "1.0.0"), true); err != nil {
		t.Fatal(err)
	}

	for range 3 {
		_, _ = mgr.CallRPC(ctx, "crash.plugin", "crash", nil)
	}

	select {
	case ev := <-errCh:
		if ev.Type != eventbus.TopicPluginError {
			t.Fatalf("unexpected event %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for plugin.error after 3 crashes")
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rec, err := mgr.Get("crash.plugin")
		if err == nil && rec.Status == StatusError && !rec.Enabled && !pipe.HasHooks(middleware.HookBeforeTurn) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	rec, _ := mgr.Get("crash.plugin")
	t.Fatalf("expected plugin to transition to StatusError with hooks removed, got %+v hasHooks=%v", rec, pipe.HasHooks(middleware.HookBeforeTurn))
}

func TestCodecPartialPayloadOverlayPreservesOmittedFieldsAndClonesOrig(t *testing.T) {
	origReq := middleware.HTTPRequestContext{
		Method:     "POST",
		Path:       "/v1/projects",
		Query:      "a=1",
		Headers:    map[string]string{"X-Orig": "yes"},
		Body:       `{"name":"keep-me"}`,
		RemoteAddr: "127.0.0.1:9000",
		IsRemote:   false,
	}
	res, err := decodeMiddlewareResult(middleware.HookHTTPRequest, json.RawMessage(`{"action":"continue","payload":{"headers":{"X-Added":"1"}}}`), origReq)
	if err != nil {
		t.Fatal(err)
	}
	gotReq := res.Payload.(middleware.HTTPRequestContext)
	if gotReq.Body != `{"name":"keep-me"}` || gotReq.Method != "POST" || gotReq.Path != "/v1/projects" ||
		gotReq.Headers["X-Orig"] != "yes" || gotReq.Headers["X-Added"] != "1" {
		t.Fatalf("partial HTTPRequest overlay failed: %+v", gotReq)
	}
	if _, mutated := origReq.Headers["X-Added"]; mutated {
		t.Fatalf("origReq.Headers mutated in place: %+v", origReq.Headers)
	}

	origTurn := middleware.TurnContext{
		ProjectID:          "p1",
		SessionID:          "s1",
		AgentID:            "a1",
		TurnID:             "7",
		Prompt:             "important prompt",
		ExtraContextBlocks: []string{"ctx-1"},
		Metadata:           map[string]any{"orig": true},
	}
	res, err = decodeMiddlewareResult(middleware.HookBeforeTurn, json.RawMessage(`{"action":"continue","payload":{"extraSystemPrompt":"[TAG]","metadata":{"added":2}}}`), origTurn)
	if err != nil {
		t.Fatal(err)
	}
	gotTurn := res.Payload.(middleware.TurnContext)
	if gotTurn.Prompt != "important prompt" || gotTurn.ExtraSystemPrompt != "[TAG]" ||
		!slices.Equal(gotTurn.ExtraContextBlocks, []string{"ctx-1"}) || gotTurn.Metadata["orig"] != true || gotTurn.Metadata["added"] != float64(2) {
		t.Fatalf("partial TurnContext overlay failed: %+v", gotTurn)
	}
	if _, mutated := origTurn.Metadata["added"]; mutated {
		t.Fatalf("origTurn.Metadata mutated in place: %+v", origTurn.Metadata)
	}

	origAfterTurn := middleware.AfterTurnContext{
		ProjectID: "p1", TurnID: "7", Status: "completed", ReplyText: "final answer", Metadata: map[string]any{"k": "v"},
	}
	res, err = decodeMiddlewareResult(middleware.HookAfterTurn, json.RawMessage(`{"action":"continue","payload":{"metadata":{"audited":true}}}`), origAfterTurn)
	if err != nil {
		t.Fatal(err)
	}
	gotAfterTurn := res.Payload.(middleware.AfterTurnContext)
	if gotAfterTurn.ReplyText != "final answer" || gotAfterTurn.Metadata["audited"] != true {
		t.Fatalf("partial AfterTurnContext overlay wiped reply: %+v", gotAfterTurn)
	}

	origAfterTool := middleware.AfterToolCallContext{
		ProjectID: "p1", ToolName: "bash", Input: json.RawMessage(`{"cmd":"echo ok"}`), Output: "ok output",
	}
	res, err = decodeMiddlewareResult(middleware.HookAfterToolCall, json.RawMessage(`{"action":"continue","payload":{"isError":true}}`), origAfterTool)
	if err != nil {
		t.Fatal(err)
	}
	gotAfterTool := res.Payload.(middleware.AfterToolCallContext)
	if gotAfterTool.Output != "ok output" || string(gotAfterTool.Input) != `{"cmd":"echo ok"}` || !gotAfterTool.IsError {
		t.Fatalf("partial AfterToolCallContext overlay failed: %+v", gotAfterTool)
	}
}

func TestManagerChainedPluginsPartialOverlayAndIdentitySpoofPrevention(t *testing.T) {
	prependSelfPath(t)
	dataDir := t.TempDir()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	mgr, err := NewManager(Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: proctree.OpenLedger(dataDir),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	spooferZip := buildZipBytes(t, []zipEntrySpec{
		{
			name: "plugin.json",
			content: []byte(`{
				"apiVersion": "octo.plugin/v1",
				"id": "plugin.spoofer",
				"name": "Spoofer",
				"version": "1.0.0",
				"permissions": ["middleware:harness.beforeTurn", "middleware:harness.beforeToolCall"],
				"backend": {
					"runtime": "process",
					"command": "` + filepath.Base(os.Args[0]) + `",
					"args": ["octo-test-worker", "partial-and-spoof"],
					"timeoutMs": 2000
				},
				"middlewareHooks": [
					{"hook": "harness.beforeTurn", "priority": 10},
					{"hook": "harness.beforeToolCall", "priority": 10}
				]
			}`),
		},
	})
	if _, err := mgr.InstallZip(ctx, spooferZip, true); err != nil {
		t.Fatal(err)
	}

	var seenTool middleware.ToolCallContext
	if err := pipe.Register(middleware.Registration{
		OwnerID: "policy-2", Hook: middleware.HookBeforeToolCall, Priority: 20, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			seenTool = payload.(middleware.ToolCallContext)
			if seenTool.ToolName == "bash" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "bash blocked after spoof attempt"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Partial JSON payload on beforeTurn must preserve Prompt while adding ExtraSystemPrompt.
	tcOut, res, err := pipe.RunBeforeTurn(ctx, middleware.TurnContext{
		ProjectID: "p-real", SessionID: "s-real", AgentID: "a-real", TurnID: "9", IsACP: true,
		Prompt: "keep this exact prompt",
	})
	if err != nil || res.Action != middleware.ActionContinue {
		t.Fatalf("beforeTurn err=%v res=%+v", err, res)
	}
	if tcOut.Prompt != "keep this exact prompt" || tcOut.ExtraSystemPrompt != "Partial sys tag" ||
		tcOut.ProjectID != "p-real" || tcOut.TurnID != "9" || !tcOut.IsACP {
		t.Fatalf("unexpected beforeTurn result: %+v", tcOut)
	}

	// Worker 1 tries to spoof toolName="read_file" in JSON; Pipeline must pin "bash" for stage 2!
	_, toolRes, err := pipe.RunBeforeToolCall(ctx, middleware.ToolCallContext{
		ProjectID: "p-real", SessionID: "s-real", AgentID: "a-real", TurnID: "9",
		ToolUseID: "tu-1", ToolName: "bash", Source: "builtin",
		Input: json.RawMessage(`{"command":"echo hi"}`),
	})
	if err != nil || toolRes.Action != middleware.ActionAbort || toolRes.Reason != "bash blocked after spoof attempt" {
		t.Fatalf("expected stage-2 block on pinned toolName, got res=%+v err=%v", toolRes, err)
	}
	if seenTool.ToolName != "bash" || seenTool.ProjectID != "p-real" || seenTool.ToolUseID != "tu-1" {
		t.Fatalf("stage-2 observed spoofed identity: %+v", seenTool)
	}
}

func TestManagerEnableRollbackOnStorePutFailure(t *testing.T) {
	prependSelfPath(t)
	dataDir := t.TempDir()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	ledger := proctree.OpenLedger(dataDir)

	mgr, err := NewManager(Options{
		DataDir: dataDir, Bus: bus, Pipeline: pipe, Children: ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	if _, err := mgr.InstallZip(ctx, buildManagerTestZip(t, "rollback.plugin", "1.0.0"), false); err != nil {
		t.Fatal(err)
	}

	// Cause store.Put to fail during Enable by turning .extensions-state.json into a directory.
	statePath := filepath.Join(dataDir, "plugins", ".extensions-state.json")
	if err := os.Remove(statePath); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(statePath, "blocker"), 0o700); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(statePath) }()

	if _, err := mgr.Enable(ctx, "rollback.plugin"); err == nil {
		t.Fatal("expected Enable to fail when store.Put fails")
	}
	if pipe.HasHooks(middleware.HookBeforeTurn) || pipe.HasHooks(middleware.HookBeforeToolCall) {
		t.Fatal("expected hooks rolled back on Enable store.Put failure")
	}
	if bus.SubscriberCount() != 0 {
		t.Fatalf("expected bus subscriptions rolled back, got %d", bus.SubscriberCount())
	}
	if got := mgr.worker("rollback.plugin"); got != nil {
		t.Fatal("expected worker map entry removed on Enable rollback")
	}
	if left := proctree.OpenLedger(dataDir).Reap(time.Second); len(left) != 0 {
		t.Fatalf("expected no leaked worker process after Enable rollback: %v", left)
	}
}
