package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

type fakeExt struct{}

func (fakeExt) ExtraTools(string, string) []tools.Def                          { return nil }
func (fakeExt) ExtraPrompt(context.Context, string, string) string             { return "" }
func (fakeExt) CheckMemoryWrite(context.Context, string, string, string) error { return nil }

type policyExt struct {
	fakeExt
	access string
	refuse error
}

func (p policyExt) AllowInReadOnly(_ context.Context, _ TurnInfo, tool string) bool {
	return tool == "peek"
}
func (p policyExt) SessionAccess(context.Context, TurnInfo, string) string { return p.access }
func (p policyExt) CheckSubmit(context.Context, string, string) error      { return p.refuse }

func extRuntime(t *testing.T, ext SessionExtension, mode string) *runtime {
	t.Helper()
	rt, _ := recapRuntime(t)
	rt.o = &Orchestrator{}
	rt.o.SetSessionExtension(ext)
	rt.mode = mode
	rt.sessionID = "ses_1"
	rt.request = "the request"
	return rt
}

func runExtTool(t *testing.T, rt *runtime, ext SessionExtension, name string) (string, *TurnInfo) {
	t.Helper()
	var seen *TurnInfo
	d := rt.extTool(ext, tools.Def{Name: name, Handle: func(ctx context.Context, _ json.RawMessage) (string, bool, error) {
		if turn, ok := TurnFromContext(ctx); ok {
			seen = &turn
		}
		return "ran", false, nil
	}})
	out, _, err := d.Handle(context.Background(), json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	return out, seen
}

// F3: extension tools are refused in ask and plan turns unless the extension allows them (fail closed).
func TestExtToolsRefusedInReadOnlyModes(t *testing.T) {
	for _, mode := range []string{projectstore.ModeAsk, projectstore.ModePlan} {
		rt := extRuntime(t, fakeExt{}, mode)
		if out, _ := runExtTool(t, rt, fakeExt{}, "change_things"); !strings.HasPrefix(out, "Refused") {
			t.Fatalf("%s: extension without a policy ran a tool: %q", mode, out)
		}
		rt = extRuntime(t, policyExt{}, mode)
		if out, _ := runExtTool(t, rt, policyExt{}, "change_things"); !strings.HasPrefix(out, "Refused") {
			t.Fatalf("%s: tool outside the policy ran: %q", mode, out)
		}
		if out, _ := runExtTool(t, rt, policyExt{}, "peek"); out != "ran" {
			t.Fatalf("%s: allowed tool refused: %q", mode, out)
		}
	}
	rt := extRuntime(t, fakeExt{}, projectstore.ModeAgent)
	out, turn := runExtTool(t, rt, fakeExt{}, "change_things")
	if out != "ran" || turn == nil || turn.Mode != projectstore.ModeAgent || turn.Request != "the request" || turn.SessionID != "ses_1" {
		t.Fatalf("agent turn: out=%q turn=%+v", out, turn)
	}
}

// F1: a SessionAccessPolicy replaces the project's access mode for approvals.
func TestSessionAccessPolicy(t *testing.T) {
	ctx := context.Background()
	rt := extRuntime(t, fakeExt{}, projectstore.ModeAgent)
	if got := rt.sessionAccess(ctx, projectstore.AccessSupervised); got != projectstore.AccessSupervised {
		t.Fatalf("no policy: %q", got)
	}
	rt = extRuntime(t, policyExt{access: projectstore.AccessFull}, projectstore.ModeAgent)
	if got := rt.sessionAccess(ctx, projectstore.AccessSupervised); got != projectstore.AccessFull {
		t.Fatalf("policy full: %q", got)
	}
	if rt.asksKind(ctx, "write") {
		t.Fatal("full access from the policy still asks for writes")
	}
	rt = extRuntime(t, policyExt{access: ""}, projectstore.ModeAgent)
	if got := rt.sessionAccess(ctx, projectstore.AccessAcceptEdits); got != projectstore.AccessAcceptEdits {
		t.Fatalf("empty policy answer keeps the project's: %q", got)
	}
}

func TestCheckSubmitPolicy(t *testing.T) {
	o := &Orchestrator{}
	if err := o.checkSubmit(context.Background(), "p", "s"); err != nil {
		t.Fatal(err)
	}
	base := errors.New("bot is disabled")
	o.SetSessionExtension(policyExt{refuse: base})
	err := o.checkSubmit(context.Background(), "p", "s")
	var refused *SubmitRefusedError
	if !errors.As(err, &refused) || !errors.Is(err, base) || refused.Reason != "bot is disabled" {
		t.Fatalf("checkSubmit = %v", err)
	}
}
