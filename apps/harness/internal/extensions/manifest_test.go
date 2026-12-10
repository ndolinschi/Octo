package extensions

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

func setupPluginTree(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, rel := range []string{
		"backend/index.mjs",
		"backend/config.schema.json",
		"frontend/index.js",
		"frontend/style.css",
	} {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestParseAndValidateValidManifestAndNonNilSlices(t *testing.T) {
	root := setupPluginTree(t)
	raw := []byte(`{
		"apiVersion": "octo.plugin/v1",
		"id": "octo.turn-auditor",
		"name": "Turn Auditor",
		"version": "1.0.0-rc.1+build.42",
		"description": "Audits turns",
		"author": "Octo",
		"permissions": [
			"middleware:harness.beforeTurn",
			"middleware:harness.beforeToolCall",
			"middleware:hardGate",
			"events:subscribe",
			"events:emit",
			"ui:slots",
			"ui:panel"
		],
		"backend": {
			"runtime": "process",
			"command": "node",
			"args": ["backend/index.mjs"],
			"timeoutMs": 3000,
			"configSchema": "backend/config.schema.json",
			"defaults": {"tagPrompt": true}
		},
		"frontend": {
			"entry": "frontend/index.js",
			"styles": ["frontend/style.css"],
			"slots": ["header.actions", "dock.panel"],
			"panels": [{"id": "inspector", "title": "Inspector"}]
		},
		"subscribedEvents": ["harness.*", "session.created"],
		"middlewareHooks": [
			{"hook": "harness.beforeTurn", "priority": 100},
			{"hook": "harness.beforeToolCall", "priority": 50, "failMode": "closed"}
		]
	}`)

	m, err := ParseAndValidate(raw, root)
	if err != nil {
		t.Fatalf("ParseAndValidate valid: %v", err)
	}
	if m.MiddlewareHooks[0].FailMode != middleware.FailOpen {
		t.Fatalf("expected default failMode open, got %q", m.MiddlewareHooks[0].FailMode)
	}

	minimal := Manifest{APIVersion: APIVersion, ID: "my-plugin", Name: "Minimal", Version: "0.1.0"}
	minimal.EnsureNonNilSlices()
	encoded, err := json.Marshal(minimal)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), ":null") {
		t.Fatalf("expected non-nil slices on marshal, got %s", encoded)
	}
}

func TestParseAndValidateRejections(t *testing.T) {
	root := setupPluginTree(t)

	cases := []struct {
		name string
		raw  string
	}{
		{"bad json", `{not-json`},
		{"bad apiVersion", `{"apiVersion":"v2","id":"good-id","name":"X","version":"1.0.0"}`},
		{"id too short", `{"apiVersion":"octo.plugin/v1","id":"ab","name":"X","version":"1.0.0"}`},
		{"id uppercase", `{"apiVersion":"octo.plugin/v1","id":"BadId","name":"X","version":"1.0.0"}`},
		{"id dotdot", `{"apiVersion":"octo.plugin/v1","id":"bad..id","name":"X","version":"1.0.0"}`},
		{"id dot_underscore", `{"apiVersion":"octo.plugin/v1","id":"bad._id","name":"X","version":"1.0.0"}`},
		{"id trailing dot", `{"apiVersion":"octo.plugin/v1","id":"bad-id.","name":"X","version":"1.0.0"}`},
		{"id reserved", `{"apiVersion":"octo.plugin/v1","id":"subscription-agents","name":"X","version":"1.0.0"}`},
		{"id reserved core", `{"apiVersion":"octo.plugin/v1","id":"core","name":"X","version":"1.0.0"}`},
		{"empty name", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"   ","version":"1.0.0"}`},
		{"long name", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"` + strings.Repeat("a", 81) + `","version":"1.0.0"}`},
		{"bad semver", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"v1.0"}`},
		{"unknown permission", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["fs:root"]}`},
		{"dup permission", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["ui:toast","ui:toast"]}`},
		{"backend wrong runtime", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"wasm","command":"x"}}`},
		{"backend abs command", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"/bin/sh"}}`},
		{"backend command outside backend/", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"frontend/index.js"}}`},
		{"backend missing relative command", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"backend/missing.js"}}`},
		{"backend args dotdot", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"node","args":["../secret"]}}`},
		{"backend drive colon command", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"C:cmd"}}`},
		{"backend bad schema path", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"node","configSchema":"frontend/index.js"}}`},
		{"frontend missing entry", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","frontend":{"entry":"frontend/missing.js"}}`},
		{"frontend bad entry ext", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","frontend":{"entry":"frontend/style.css"}}`},
		{"frontend bad style", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","frontend":{"entry":"frontend/index.js","styles":["frontend/index.js"]}}`},
		{"frontend slots without perm", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","frontend":{"entry":"frontend/index.js","slots":["header.actions"]}}`},
		{"frontend bad slot", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["ui:slots"],"frontend":{"entry":"frontend/index.js","slots":["root.godmode"]}}`},
		{"frontend panels without perm", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","frontend":{"entry":"frontend/index.js","panels":[{"id":"inspector","title":"Inspector"}]}}`},
		{"frontend bad panel", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["ui:panel"],"frontend":{"entry":"frontend/index.js","panels":[{"id":"Bad Panel","title":"x"}]}}`},
		{"events without perm", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","subscribedEvents":["session.created"]}`},
		{"events bad pattern", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["events:subscribe"],"subscribedEvents":["harness.*.x"]}`},
		{"hooks without backend", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["middleware:http.request"],"middlewareHooks":[{"hook":"http.request"}]}`},
		{"hook without perm", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"node"},"middlewareHooks":[{"hook":"http.request"}]}`},
		{"hook closed without hardGate", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["middleware:http.request"],"backend":{"runtime":"process","command":"node"},"middlewareHooks":[{"hook":"http.request","failMode":"closed"}]}`},
		{"hook unknown", `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","backend":{"runtime":"process","command":"node"},"middlewareHooks":[{"hook":"kernel.panic"}]}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseAndValidate([]byte(tc.raw), root)
			if !errors.Is(err, ErrManifestInvalid) {
				t.Fatalf("ParseAndValidate(%s) err = %v, want ErrManifestInvalid", tc.name, err)
			}
		})
	}

	t.Run("panels allowed with ui:panel only", func(t *testing.T) {
		raw := `{"apiVersion":"octo.plugin/v1","id":"good-id","name":"X","version":"1.0.0","permissions":["ui:panel"],"frontend":{"entry":"frontend/index.js","panels":[{"id":"inspector","title":"Inspector"}]}}`
		if _, err := ParseAndValidate([]byte(raw), root); err != nil {
			t.Fatalf("expected panels with ui:panel to pass: %v", err)
		}
	})
}
