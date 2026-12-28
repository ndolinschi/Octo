package orchestrator_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestPlanModeCompletionSignalAndApproveWithNextMode(t *testing.T) {
	r := newACPRig(t, mockllm.New(0))
	folder := t.TempDir()
	pid := r.projectAt(t, folder)

	if _, _, err := r.orch.SetSessionMode(context.Background(), pid, "", modes.ModePlan, false, false); err != nil {
		t.Fatal(err)
	}
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()
	if _, err := r.orch.Start(context.Background(), pid, "draft a plan for auth"); err != nil {
		t.Fatal(err)
	}
	col := collectTurn(t, ch)
	if col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("plan turn status = %s", col.status)
	}
	planEvents := col.of(events.PlanCreated)
	if len(planEvents) != 1 {
		t.Fatalf("expected 1 plan.created event, got %d", len(planEvents))
	}
	planObj := planEvents[0]["plan"].(map[string]any)
	planID := planObj["id"].(string)
	if _, ok := planEvents[0]["suggested_next_modes"]; !ok {
		t.Fatalf("expected suggested_next_modes on plan.created, got %+v", planEvents[0])
	}
	finEvents := col.of(events.TurnFinished)
	if len(finEvents) != 1 || finEvents[0]["plan_ready"] != true || finEvents[0]["plan_id"] != planID {
		t.Fatalf("expected plan_ready=true and plan_id=%s on turn.finished, got %+v", planID, finEvents)
	}

	// The plan waits for the person: the session and the project say so, with nothing to count and nothing running.
	needsYou := func(want bool) {
		t.Helper()
		sid := r.defaultSession(t, pid)
		v := r.view(t, pid, sid)
		p, err := r.svc.Get(context.Background(), pid)
		if err != nil {
			t.Fatal(err)
		}
		list, err := r.svc.List(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		sum := list[0]
		attention := r.orch.SessionsAttention(pid)
		if v.NeedsYou != want || p.NeedsYou != want || sum.NeedsYou != want || (p.Attention == "needs_you") != want ||
			(sum.Attention == "needs_you") != want || (p.Sessions.NeedsYou == 1) != want || (sum.Sessions.NeedsYou == 1) != want ||
			(len(attention) == 1 && attention[0].NeedsYou) != want {
			t.Fatalf("needs you: session %v, project %v %q %d, summary %v %q %d, attention %+v; want %v", v.NeedsYou,
				p.NeedsYou, p.Attention, p.Sessions.NeedsYou, sum.NeedsYou, sum.Attention, sum.Sessions.NeedsYou, attention, want)
		}
		if v.State == projectstore.SessionWaiting {
			t.Fatal("a plan holds no turn: the session is not waiting")
		}
	}
	needsYou(true)
	// The open project reads the events, not the API: the last session.updated and project.attention say it too.
	announced := func(ch <-chan events.Event) {
		t.Helper()
		var session bool
		for {
			select {
			case ev := <-ch:
				var d struct {
					NeedsYou bool `json:"needs_you"`
					Session  struct {
						NeedsYou bool `json:"needs_you"`
					} `json:"session"`
				}
				if err := json.Unmarshal(ev.Data, &d); err != nil {
					t.Fatal(err)
				}
				switch ev.Type {
				case events.SessionUpdated:
					session = d.Session.NeedsYou
				case events.ProjectAttention:
					if !session || !d.NeedsYou {
						t.Fatalf("after the plan turn: session needs_you %v, project.attention %v", session, d.NeedsYou)
					}
					return
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("no project.attention after the plan turn (session needs_you %v)", session)
			}
		}
	}
	announced(ch)
	// The request that moves on from a plan says so at once.
	movedOn := func(col collected) {
		t.Helper()
		got := col.of(events.ProjectAttention)
		if len(got) == 0 || got[0]["needs_you"] != false {
			t.Fatalf("project.attention of the next request = %v; want needs_you false", got)
		}
	}

	// Approve plan & switch to accept_edits.
	ch2, cancel2 := r.hub.Subscribe(pid)
	defer cancel2()
	approved, _, err := r.orch.ApprovePlanWithMode(context.Background(), pid, planID, modes.ModeAcceptEdits, false, false)
	if err != nil {
		t.Fatalf("ApprovePlanWithMode: %v", err)
	}
	if approved.Status != projectstore.PlanApproved {
		t.Fatalf("approved status = %s", approved.Status)
	}
	col2 := collectTurn(t, ch2)
	if col2.status != string(projectstore.StatusCompleted) {
		t.Fatalf("post-approve turn status = %s", col2.status)
	}
	rep, err := r.orch.SessionModes(context.Background(), pid, "")
	if err != nil {
		t.Fatal(err)
	}
	if rep.CurrentMode != modes.ModeAcceptEdits {
		t.Fatalf("expected session mode switched to accept_edits, got %q", rep.CurrentMode)
	}
	movedOn(col2)
	needsYou(false)
	// A plan the person moved on from does not wait any more.
	for _, step := range []struct{ mode, text string }{{modes.ModePlan, "another plan"}, {modes.ModeDefault, "never mind, say hi"}} {
		if _, _, err := r.orch.SetSessionMode(context.Background(), pid, "", step.mode, false, false); err != nil {
			t.Fatal(err)
		}
		ch3, cancel3 := r.hub.Subscribe(pid)
		if _, err := r.orch.Start(context.Background(), pid, step.text); err != nil {
			t.Fatal(err)
		}
		col3 := collectTurn(t, ch3)
		if step.mode == modes.ModePlan {
			announced(ch3)
		} else {
			movedOn(col3)
		}
		cancel3()
		needsYou(step.mode == modes.ModePlan)
	}
	// Approving the same plan again fails with ErrPlanNotPending.
	if _, _, err := r.orch.ApprovePlanWithMode(context.Background(), pid, planID, modes.ModeDefault, false, false); !errors.Is(err, orchestrator.ErrPlanNotPending) {
		t.Fatalf("expected ErrPlanNotPending, got %v", err)
	}
}

func TestCodeModeWithReviewerModAllowsReadAndBlocksWriteAndExec(t *testing.T) {
	modesDir := t.TempDir()
	st, err := modes.OpenStore(modesDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.Create(modes.ModeSpec{
		ID:       "reviewer",
		Name:     "Reviewer",
		BaseMode: modes.ModePlan,
		ToolPolicy: &modes.ToolPolicy{
			Allow: []modes.ToolPolicyEntry{{ToolKind: "read"}, {ToolKind: "search"}},
			Deny: []modes.ToolPolicyEntry{
				{ToolKind: "write", Reason: "reviewer blocks write"},
				{ToolKind: "edit", Reason: "reviewer blocks edit"},
				{ToolKind: "exec", Reason: "reviewer blocks exec"},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}

	var seenBody string
	llm := newScriptedToolLLM(t, func(step int, body string) []map[string]any {
		if step == 1 {
			snippet := `
const content = await octo.fs.read("README.md");
let editErr = "";
try {
  await octo.fs.edit({ path: "README.md", old_string: "hello", new_string: "mutated" });
} catch (e) {
  editErr = String(e);
}
return { content: content.trim(), editErr };
`
			return []map[string]any{
				{"type": "tool_use", "id": "cm-rev-1", "name": "run_code", "input": map[string]any{"code": snippet}},
			}
		}
		seenBody = body
		return []map[string]any{{"type": "text", "text": "review complete"}}
	})

	r := newACPRigOpts(t, llm, func(o *orchestrator.Options) {
		o.Modes = st
		o.CodeMode = orchestrator.NewCodeModeFactory()
	})
	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, "README.md"), []byte("hello world\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pid := r.projectAt(t, folder)
	db, err := r.store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.SetCodeMode(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.orch.SetSessionMode(context.Background(), pid, "", modes.QualifiedLocalID("reviewer"), false, false); err != nil {
		t.Fatal(err)
	}

	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()
	if _, err := r.orch.Start(context.Background(), pid, "review README.md"); err != nil {
		t.Fatal(err)
	}
	if col := collectTurn(t, ch); col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("turn status = %s", col.status)
	}
	if !strings.Contains(seenBody, "hello world") {
		t.Fatalf("expected run_code octo.fs.read to succeed under Reviewer mod, got: %s", seenBody)
	}
	if !strings.Contains(seenBody, "reviewer blocks edit") {
		t.Fatalf("expected octo.fs.edit to be denied inside run_code by Reviewer mod, got: %s", seenBody)
	}
	raw, err := os.ReadFile(filepath.Join(folder, "README.md"))
	if err != nil || string(raw) != "hello world\n" {
		t.Fatalf("README.md should be untouched, got %q err=%v", string(raw), err)
	}
}
