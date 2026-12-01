package orchestrator

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// In Plan and Ask an ACP permission request passes on its own only for a think, a read or search inside the project,
// or a read-only command; every other kind, an unknown one or none at all is refused.
func TestACPModeAllowsByKindInReadOnlyModes(t *testing.T) {
	for _, mode := range []string{projectstore.ModePlan, projectstore.ModeAsk} {
		rt, proj, _ := pathsRT(t, mode)
		inside := []acp.Location{{Path: filepath.Join(proj, "README.md")}}
		cmd := func(c string) json.RawMessage { b, _ := json.Marshal(map[string]any{"command": c}); return b }
		cases := []struct {
			name string
			call acp.ToolCall
			want bool
		}{
			{"think", acp.ToolCall{Kind: "think"}, true},
			{"read", acp.ToolCall{Kind: "read", Locations: inside}, true},
			{"search", acp.ToolCall{Kind: "search", Locations: inside}, true},
			{"execute read-only", acp.ToolCall{Kind: "execute", RawInput: cmd("git status")}, true},
			{"execute writes", acp.ToolCall{Kind: "execute", RawInput: cmd("rm -rf src")}, false},
			{"execute sets the clock", acp.ToolCall{Kind: "execute", RawInput: cmd("date -s 2020-01-01")}, false},
			{"execute no command", acp.ToolCall{Kind: "execute"}, false},
			{"fetch", acp.ToolCall{Kind: "fetch"}, false},
			{"edit in the project", acp.ToolCall{Kind: "edit", Locations: inside}, false},
			{"delete", acp.ToolCall{Kind: "delete", Locations: inside}, false},
			{"move", acp.ToolCall{Kind: "move", Locations: inside}, false},
			{"switch_mode", acp.ToolCall{Kind: "switch_mode"}, false},
			{"other", acp.ToolCall{Kind: "other", Locations: inside}, false},
			{"no kind", acp.ToolCall{Locations: inside}, false},
			{"unknown kind", acp.ToolCall{Kind: "frobnicate", Locations: inside}, false},
			{"kind in capitals", acp.ToolCall{Kind: "READ", Locations: inside}, false},
		}
		for _, c := range cases {
			if got := rt.acpModeAllows(c.call); got != c.want {
				t.Errorf("%s: %s: acpModeAllows = %v, want %v", mode, c.name, got, c.want)
			}
		}
	}
}

// The built-in loop's read-only guard: in Plan and Ask the bash tool runs only read-only commands and the write
// tools are refused before their handler; in Agent mode nothing is decorated.
func TestGuardModeBashRunsOnlyReadOnlyCommands(t *testing.T) {
	for _, mode := range []string{projectstore.ModePlan, projectstore.ModeAsk, projectstore.ModeAgent} {
		rt, _, outside := pathsRT(t, mode)
		reg := tools.NewRegistry()
		var ran []string
		for _, name := range []string{local.ToolBash, local.ToolWriteFile, local.ToolEdit} {
			name := name
			if err := reg.Register(tools.Def{Name: name, Handle: func(context.Context, json.RawMessage) (string, bool, error) {
				ran = append(ran, name)
				return "ran", false, nil
			}}); err != nil {
				t.Fatal(err)
			}
		}
		rt.guardMode(reg)
		call := func(name string, in map[string]any) string {
			t.Helper()
			d, ok := reg.Get(name)
			if !ok {
				t.Fatalf("%s not registered", name)
			}
			b, _ := json.Marshal(in)
			out, _, err := d.Handle(context.Background(), b)
			if err != nil {
				t.Fatal(err)
			}
			return out
		}
		readOnly := mode != projectstore.ModeAgent
		for c, allowed := range map[string]bool{
			"ls":                         true,
			"cat README.md":              true,
			"git status":                 true,
			"grep -rn foo . | head":      true,
			"rm -rf src":                 false,
			"date -s 2020-01-01":         false,
			"cat README.md > copy.md":    false,
			"ls; touch x":                false,
			"cat " + outside + "/secret": false,
			"git push":                   false,
			"find . -delete":             false,
			"sed -i s/a/b/ README.md":    false,
			"":                           false,
		} {
			ran = nil
			out := call(local.ToolBash, map[string]any{"command": c})
			want := allowed || !readOnly
			if got := len(ran) == 1; got != want {
				t.Errorf("%s: bash %q ran = %v, want %v (%s)", mode, c, got, want, out)
			}
			if !want && !strings.Contains(out, "Refused:") {
				t.Errorf("%s: bash %q refusal = %q", mode, c, out)
			}
		}
		for _, name := range []string{local.ToolWriteFile, local.ToolEdit} {
			ran = nil
			out := call(name, map[string]any{"path": "README.md"})
			if got := len(ran) == 1; got == readOnly {
				t.Errorf("%s: %s ran = %v (%s)", mode, name, got, out)
			}
		}
	}
}
