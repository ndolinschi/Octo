package orchestrator

import (
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestParseAutopilotDecision(t *testing.T) {
	tests := []struct {
		name       string
		raw        string
		wantAction string
		wantMsg    string
		wantErr    bool
	}{
		{
			name:       "plain json continue",
			raw:        `{"action":"continue","message":"Run go test now.","reason":"tests not run yet"}`,
			wantAction: "continue",
			wantMsg:    "Run go test now.",
		},
		{
			name:       "fenced json done",
			raw:        "Here is my review:\n```json\n{\"action\":\"DONE\",\"message\":\"\",\"reason\":\"all done\"}\n```",
			wantAction: "done",
		},
		{
			name:       "escalate with prose",
			raw:        `Thinking... {"action":"escalate","reason":"Needs production credentials"}`,
			wantAction: "escalate",
		},
		{
			name:    "continue without message fails",
			raw:     `{"action":"continue","message":"   ","reason":"keep going"}`,
			wantErr: true,
		},
		{
			name:    "unknown action fails",
			raw:     `{"action":"retry","message":"again"}`,
			wantErr: true,
		},
		{
			name:    "garbage fails",
			raw:     `no json object here`,
			wantErr: true,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			d, err := parseAutopilotDecision(tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %+v", d)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if d.Action != tc.wantAction || d.Message != tc.wantMsg {
				t.Fatalf("got (%q, %q), want (%q, %q)", d.Action, d.Message, tc.wantAction, tc.wantMsg)
			}
		})
	}
}

func TestParseAutopilotInputDecision(t *testing.T) {
	d, err := parseAutopilotInputDecision("```json\n{\"action\":\"submit\",\"values\":{\"db\":\"postgres\",\"tls\":true},\"reason\":\"ok\"}\n```")
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if d.Action != "submit" || d.Values["db"] != "postgres" || d.Values["tls"] != true {
		t.Fatalf("unexpected decision: %+v", d)
	}
	dEmpty, err := parseAutopilotInputDecision(`{"action":"submit","values":{}}`)
	if err != nil || dEmpty.Action != "submit" || dEmpty.Values == nil {
		t.Fatalf("expected valid submit with empty values, got %+v err=%v", dEmpty, err)
	}
	if _, err := parseAutopilotInputDecision(`{"action":"unknown"}`); err == nil {
		t.Fatal("expected error for unknown input action")
	}
	d2, err := parseAutopilotInputDecision(`{"action":"escalate","reason":"ambiguous"}`)
	if err != nil || d2.Action != "escalate" {
		t.Fatalf("expected escalate, got %+v err=%v", d2, err)
	}
}

func TestHasPasswordField(t *testing.T) {
	nonSecret := inputs.FromFields([]inputs.Field{{ID: "db", Label: "Database", Kind: "text"}})
	if hasPasswordField(nonSecret) {
		t.Fatal("non-secret schema reported password field")
	}
	secret := inputs.FromFields([]inputs.Field{
		{ID: "db", Label: "Database", Kind: "text"},
		{ID: "api_key", Label: "API Key", Kind: "secret"},
	})
	if !hasPasswordField(secret) {
		t.Fatal("secret schema did not report password field")
	}
}

func TestFormatJudgeConversationLabelsAndPinning(t *testing.T) {
	text := func(s string) []projectstore.ContentBlock {
		return []projectstore.ContentBlock{{Type: "text", Text: &s}}
	}
	msgs := []projectstore.Message{
		{ID: 1, Role: "user", Content: text("Build a REST API using Postgres.")},
		{ID: 2, Role: "assistant", Content: text("Which database should I use?")},
		{ID: 3, Role: "user", Command: AutopilotCommand, Content: text("Use Postgres as requested.")},
		{ID: 4, Role: "assistant", Content: text("Implemented and tested.")},
	}
	got := formatJudgeConversation(msgs)
	for _, want := range []string{
		"human: Build a REST API using Postgres.",
		"assistant: Which database should I use?",
		"autopilot: Use Postgres as requested.",
		"assistant: Implemented and tested.",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("formatJudgeConversation missing %q in:\n%s", want, got)
		}
	}
}

func TestPickJudgeACPMode(t *testing.T) {
	askAndPlan := []acp.SessionMode{
		{ID: "auto", Name: "Auto"},
		{ID: "plan", Name: "Plan"},
		{ID: "ask", Name: "Ask"},
		{ID: "default", Name: "Default"},
	}
	if got := pickJudgeACPMode(askAndPlan, "auto"); got != "ask" {
		t.Fatalf("got %q, want ask", got)
	}
	planOnly := []acp.SessionMode{
		{ID: "auto", Name: "Auto"},
		{ID: "plan", Name: "Plan"},
		{ID: "default", Name: "Default"},
	}
	if got := pickJudgeACPMode(planOnly, "auto"); got != "plan" {
		t.Fatalf("got %q, want plan", got)
	}
	selfApproveFallback := []acp.SessionMode{
		{ID: "bypassPermissions", Name: "Bypass"},
		{ID: "default", Name: "Default"},
	}
	if got := pickJudgeACPMode(selfApproveFallback, "bypassPermissions"); got != "default" {
		t.Fatalf("got %q, want default", got)
	}
	if got := pickJudgeACPMode(selfApproveFallback, "default"); got != "" {
		t.Fatalf("already non-self-approving got %q, want empty", got)
	}
}
