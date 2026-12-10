package middleware

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestNormalizeToolIdentityAndShortCircuitResult(t *testing.T) {
	cases := []struct {
		raw      string
		acpKind  string
		input    string
		wantKind ToolKind
		wantPath string
		wantCmd  string
	}{
		{"read_file", "", `{"path":"a.go"}`, ToolKindRead, "a.go", ""},
		{"fs/read_text_file", "", `{"path":"b.go"}`, ToolKindRead, "b.go", ""},
		{"list_dir", "", `{}`, ToolKindRead, "", ""},
		{"write_file", "", `{"path":".env","content":"x"}`, ToolKindWrite, ".env", ""},
		{"fs/write_text_file", "", `{"path":"c.md"}`, ToolKindWrite, "c.md", ""},
		{"edit", "", `{"path":"d.go"}`, ToolKindEdit, "d.go", ""},
		{"bash", "", `{"command":"go test ./..."}`, ToolKindExec, "", "go test ./..."},
		{"terminal/create", "", `{"command":"sh","args":["-c","echo hi"]}`, ToolKindExec, "", "sh -c echo hi"},
		{"web_fetch", "", `{"url":"https://example.com"}`, ToolKindFetch, "", ""},
		{"glob", "", `{"pattern":"**/*.go"}`, ToolKindSearch, "", ""},
		{"search_files", "", `{"pattern":"foo"}`, ToolKindSearch, "", ""},
		{"spawn_agent", "", `{"task":"x"}`, ToolKindOther, "", ""},
		{"run_code", "", `{"code":"return 1"}`, ToolKindOther, "", ""},
		{"Run tests", "execute", `{"raw_input":{"command":"npm test"}}`, ToolKindExec, "", "npm test"},
	}
	for _, tc := range cases {
		id := NormalizeToolIdentity("ag1", tc.raw, tc.acpKind, json.RawMessage(tc.input))
		if id.ToolKind != tc.wantKind || id.Path != tc.wantPath || id.Command != tc.wantCmd || id.AgentID != "ag1" || id.RawName != tc.raw {
			t.Errorf("NormalizeToolIdentity(%q,%q) = %+v, want kind=%q path=%q cmd=%q", tc.raw, tc.acpKind, id, tc.wantKind, tc.wantPath, tc.wantCmd)
		}
	}

	// Short-circuit preserves ToolResult while pinning Enforcement, Identity, and Mode.
	p := NewPipeline(Options{})
	mustRegister(t, p, Registration{
		OwnerID: "sc", Hook: HookBeforeToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(ToolCallContext)
			tc.Enforcement = EnforcementDisplayOnly
			tc.Mode = "tampered"
			tc.Result = &ToolResult{Output: "cached", IsError: false}
			return Result{Action: ActionShortCircuit, Payload: tc}, nil
		},
	})
	out, res, err := p.RunBeforeToolCall(context.Background(), ToolCallContext{
		ToolName:    "read_file",
		Enforcement: EnforcementFull,
		Mode:        "plan",
		Identity:    ToolIdentity{AgentID: "a1", ToolKind: ToolKindRead, Path: "x.txt", RawName: "read_file"},
	})
	if err != nil || res.Action != ActionShortCircuit || out.Result == nil || out.Result.Output != "cached" {
		t.Fatalf("short-circuit failed: out=%+v res=%+v err=%v", out, res, err)
	}
	if out.Enforcement != EnforcementFull || out.Mode != "plan" {
		t.Fatalf("pinning failed: enforcement=%q mode=%q", out.Enforcement, out.Mode)
	}

	// AfterTurnContext with nil Usage explicitly marshals "usage":null.
	raw, err := json.Marshal(AfterTurnContext{ProjectID: "p1", Status: "completed", Usage: nil})
	if err != nil || !strings.Contains(string(raw), `"usage":null`) {
		t.Fatalf("expected explicit usage:null, got %s err=%v", raw, err)
	}
}
