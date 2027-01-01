package plugins_test

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
)

func TestLoginManifestValidation(t *testing.T) {
	tests := []struct {
		name    string
		agent   string
		wantErr string
	}{
		{
			name:  "command argv",
			agent: `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["copilot","login"],"kind":"device_code","timeoutSec":120}]}}`,
		},
		{
			name:    "both command and args",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["a"],"args":["b"]}]}}`,
			wantErr: "not both",
		},
		{
			name:    "bad kind",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["sh"],"kind":"oauth"}]}}`,
			wantErr: "kind",
		},
		{
			name:    "newline in argv",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["sh","bad\narg"]}]}}`,
			wantErr: "control",
		},
		{
			name:    "bad success regex",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["sh"],"success":{"outputRegex":"("}}]}}`,
			wantErr: "outputRegex",
		},
		{
			name:    "success regex too long",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["sh"],"success":{"outputRegex":"` + strings.Repeat("a", 513) + `"}}]}}`,
			wantErr: "longer than",
		},
		{
			name:    "missing login command path",
			agent:   `{"id":"a","command":"sh","auth":{"hint":"h","login":[{"id":"x","label":"X","command":["bin/missing-copilot","login"]}]}}`,
			wantErr: "was not found",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			data := t.TempDir()
			writePlugin(t, filepath.Join(data, "plugins"), "p", `{"name":"p","version":"1","agents":[`+tc.agent+`]}`)
			p := find(t, plugins.Load(context.Background(), data, nil, nil), "p")
			if tc.wantErr == "" {
				if len(p.Errors) != 0 {
					t.Fatalf("errors = %v", p.Errors)
				}
				return
			}
			if len(p.Errors) != 1 || !strings.Contains(p.Errors[0], tc.wantErr) {
				t.Fatalf("plugin = %+v, want error containing %q", p, tc.wantErr)
			}
		})
	}
}
