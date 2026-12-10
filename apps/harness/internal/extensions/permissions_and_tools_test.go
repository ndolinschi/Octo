package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

func TestValidatePermissionsAndFrontendStaticScan(t *testing.T) {
	t.Run("panels requires ui:panel not ui:slots", func(t *testing.T) {
		root := setupPluginTree(t)
		raw := `{
			"apiVersion": "octo.plugin/v1",
			"id": "panel-bad",
			"name": "Panel Bad",
			"version": "1.0.0",
			"permissions": ["ui:slots"],
			"frontend": {
				"entry": "frontend/index.js",
				"panels": [{"id": "inspect", "title": "Inspect"}]
			}
		}`
		_, err := ParseAndValidate([]byte(raw), root)
		if !errors.Is(err, ErrManifestInvalid) || !strings.Contains(err.Error(), PermUIPanel) {
			t.Fatalf("expected ErrManifestInvalid naming ui:panel, got %v", err)
		}
	})

	t.Run("frontend calling sdk.events.subscribe without events:subscribe is rejected", func(t *testing.T) {
		root := setupPluginTree(t)
		js := `export function activate(sdk) {
			sdk.slots.register("header.actions", () => {});
			sdk.events.subscribe("harness.turn.completed", () => {});
		}`
		if err := os.WriteFile(filepath.Join(root, "frontend/index.js"), []byte(js), 0o600); err != nil {
			t.Fatal(err)
		}
		raw := `{
			"apiVersion": "octo.plugin/v1",
			"id": "missing-ev-perm",
			"name": "Missing Events Perm",
			"version": "1.0.0",
			"permissions": ["ui:slots"],
			"frontend": {
				"entry": "frontend/index.js",
				"slots": ["header.actions"]
			}
		}`
		_, err := ParseAndValidate([]byte(raw), root)
		if !errors.Is(err, ErrManifestInvalid) || !strings.Contains(err.Error(), PermEventsSubscribe) {
			t.Fatalf("expected ErrManifestInvalid naming events:subscribe, got %v", err)
		}
	})

	t.Run("commented-out sdk calls do not trigger false missing permission", func(t *testing.T) {
		root := setupPluginTree(t)
		js := `// sdk.events.subscribe("harness.*", () => {});
		/* sdk.ui.toast("ignored"); */
		export function activate(sdk) {
			sdk.slots.register("header.actions", () => {});
		}`
		if err := os.WriteFile(filepath.Join(root, "frontend/index.js"), []byte(js), 0o600); err != nil {
			t.Fatal(err)
		}
		raw := `{
			"apiVersion": "octo.plugin/v1",
			"id": "comment-safe",
			"name": "Comment Safe",
			"version": "1.0.0",
			"permissions": ["ui:slots"],
			"frontend": {
				"entry": "frontend/index.js",
				"slots": ["header.actions"]
			}
		}`
		if _, err := ParseAndValidate([]byte(raw), root); err != nil {
			t.Fatalf("expected valid manifest, got %v", err)
		}
	})

	t.Run("tools requires tools:provide and backend", func(t *testing.T) {
		root := setupPluginTree(t)
		noPerm := `{
			"apiVersion": "octo.plugin/v1",
			"id": "tool-noperm",
			"name": "Tool NoPerm",
			"version": "1.0.0",
			"backend": {"runtime": "process", "command": "node", "args": ["backend/index.mjs"]},
			"tools": [{"name": "stats", "description": "Get stats"}]
		}`
		if _, err := ParseAndValidate([]byte(noPerm), root); !errors.Is(err, ErrManifestInvalid) {
			t.Fatalf("expected ErrManifestInvalid without tools:provide, got %v", err)
		}
		valid := `{
			"apiVersion": "octo.plugin/v1",
			"id": "tool-ok",
			"name": "Tool OK",
			"version": "1.0.0",
			"permissions": ["tools:provide"],
			"backend": {"runtime": "process", "command": "node", "args": ["backend/index.mjs"]},
			"tools": [{"name": "stats", "description": "Get stats", "readOnly": true}]
		}`
		m, err := ParseAndValidate([]byte(valid), root)
		if err != nil {
			t.Fatalf("expected valid tool manifest, got %v", err)
		}
		if len(m.Tools) != 1 || m.Tools[0].Name != "stats" {
			t.Fatalf("unexpected tools: %+v", m.Tools)
		}
	})
}

func TestExamplePluginsValidateCleanly(t *testing.T) {
	// Verify all three example plugins pass ParseAndValidate including static frontend permission scanning.
	for _, rel := range []string{
		"../../../../examples/plugins/turn-auditor",
		"../../../../examples/plugins/turn-meter",
		"../../../../examples/plugins/mods-pack",
	} {
		dir, err := filepath.Abs(rel)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "plugin.json"))
		if err != nil {
			t.Fatalf("read %s/plugin.json: %v", dir, err)
		}
		m, err := ParseAndValidate(raw, dir)
		if err != nil {
			t.Fatalf("ParseAndValidate(%s): %v", rel, err)
		}
		if m.ID == "" {
			t.Fatalf("empty id for %s", rel)
		}
	}
}

func TestEnableFailsValidationAndSurfacesErrors(t *testing.T) {
	dataDir := t.TempDir()
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	mgr, err := NewManager(Options{DataDir: dataDir, Bus: bus, Pipeline: pipe})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = mgr.Shutdown(context.Background()) }()

	// Install a valid frontend+modes plugin first.
	validManifest := `{
		"apiVersion": "octo.plugin/v1",
		"id": "perm.check",
		"name": "Perm Check",
		"version": "1.0.0",
		"permissions": ["ui:slots"],
		"frontend": {"entry": "frontend/index.js", "slots": ["header.actions"]},
		"modes": [{"id": "strict", "name": "Strict", "baseMode": "plan"}]
	}`
	zipBytes := buildZipBytes(t, []zipEntrySpec{
		{name: "plugin.json", content: []byte(validManifest)},
		{name: "frontend/index.js", content: []byte("export function activate(sdk) { sdk.slots.register('header.actions', () => {}); }\n")},
	})
	rec, err := mgr.InstallZip(context.Background(), zipBytes, true)
	if err != nil {
		t.Fatalf("InstallZip: %v", err)
	}
	if rec.Status != StatusActive {
		t.Fatalf("status = %s, want active", rec.Status)
	}
	if activeModes := mgr.ActiveModes(); len(activeModes) != 1 || activeModes[0].QualifiedID != modes.QualifiedPluginID("perm.check", "strict") {
		t.Fatalf("ActiveModes = %+v", activeModes)
	}

	// Simulate frontend/index.js later calling sdk.events.subscribe without permission, then re-enabling.
	if _, err := mgr.Disable(context.Background(), "perm.check"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rec.InstallDir, "frontend", "index.js"),
		[]byte("export function activate(sdk) { sdk.events.subscribe('harness.*', () => {}); }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	errRec, err := mgr.Enable(context.Background(), "perm.check")
	if !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("expected ErrPermissionDenied on Enable, got %v", err)
	}
	if errRec.Status != StatusError || errRec.Enabled || len(errRec.ValidationErrors) == 0 {
		t.Fatalf("expected StatusError with validationErrors, got %+v", errRec)
	}
	if !strings.Contains(errRec.ValidationErrors[0], PermEventsSubscribe) {
		t.Fatalf("expected events:subscribe in validationErrors, got %+v", errRec.ValidationErrors)
	}

	// Test RecordFrontendError transitions an active plugin to StatusError.
	if err := os.WriteFile(filepath.Join(rec.InstallDir, "frontend", "index.js"),
		[]byte("export function activate() {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Enable(context.Background(), "perm.check"); err != nil {
		t.Fatalf("re-enable: %v", err)
	}
	reported, err := mgr.RecordFrontendError(context.Background(), "perm.check", "missing ui:toast", []string{"missing ui:toast"})
	if err != nil {
		t.Fatal(err)
	}
	if reported.Status != StatusError || reported.Enabled || reported.LastError != "missing ui:toast" {
		t.Fatalf("unexpected reported record: %+v", reported)
	}
	if len(mgr.ActiveModes()) != 0 {
		t.Fatalf("expected errored plugin modes removed, got %+v", mgr.ActiveModes())
	}
}

func TestDecodeMiddlewareShortCircuitToolResult(t *testing.T) {
	orig := middleware.ToolCallContext{
		ToolName:    "read_file",
		Enforcement: middleware.EnforcementFull,
		Identity:    middleware.ToolIdentity{AgentID: "a1", ToolKind: middleware.ToolKindRead, Path: "cached.txt", RawName: "read_file"},
	}
	raw := json.RawMessage(`{"action":"short_circuit","result":{"output":"cached content","isError":false}}`)
	res, err := decodeMiddlewareResult(middleware.HookBeforeToolCall, raw, orig)
	if err != nil {
		t.Fatalf("decodeMiddlewareResult: %v", err)
	}
	if res.Action != middleware.ActionShortCircuit {
		t.Fatalf("action = %s", res.Action)
	}
	tc := res.Payload.(middleware.ToolCallContext)
	if tc.Result == nil || tc.Result.Output != "cached content" || tc.Result.IsError {
		t.Fatalf("unexpected ToolResult: %+v", tc.Result)
	}
}
