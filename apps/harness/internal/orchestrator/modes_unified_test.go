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
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestACPNativeModesAndCurrentModeUpdateSync(t *testing.T) {
	ag := fakeAgent("claude-mock", true)
	ag.Env[fakeacp.EnvModes] = "claude+custom"
	ag.Env[fakeacp.EnvLoadSession] = "1"

	r := newACPRigOpts(t, mockllm.New(0), nil, ag)
	folder := t.TempDir()
	pid := createACPProject(t, r, "native-modes", folder, plugins.ACPPrefix+"claude-mock")
	p := struct{ ID string }{ID: pid}

	// Start a first turn so the ACP session opens and advertises its native modes.
	reply, _ := runSingleACPTurn(t, r, p.ID, "[mode]")
	if !strings.Contains(reply, "mode=default") {
		t.Fatalf("expected initial mode=default, got %q", reply)
	}

	rep, err := r.orch.SessionModes(context.Background(), p.ID, "")
	if err != nil {
		t.Fatalf("SessionModes: %v", err)
	}
	byID := map[string]modes.SessionModeInfo{}
	for _, item := range rep.Modes {
		byID[item.ID] = item
	}
	if byID[modes.ModeDefault].Enforcement != modes.EnforcementNative ||
		byID[modes.ModeAcceptEdits].Enforcement != modes.EnforcementNative ||
		byID[modes.ModePlan].Enforcement != modes.EnforcementNative {
		t.Fatalf("expected default/accept_edits/plan marked native, got %+v", rep.Modes)
	}
	if byID[modes.ModeBypass].Enforcement != modes.EnforcementOcto || !byID[modes.ModeBypass].RequiresConfirmation {
		t.Fatalf("expected bypass marked octo with requires_confirmation, got %+v", byID[modes.ModeBypass])
	}
	if custom, ok := byID["acp:customReview"]; !ok || custom.Group != modes.GroupNative || custom.Enforcement != modes.EnforcementNative {
		t.Fatalf("expected custom native ACP mode acp:customReview, got %+v", rep.Modes)
	}

	// Bypass requires explicit confirmation and refuses remote devices.
	if _, _, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.ModeBypass, false, false); err == nil {
		t.Fatal("expected unconfirmed bypass to fail")
	}
	if _, _, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.ModeBypass, true, true); err == nil {
		t.Fatal("expected remote bypass to fail")
	}

	// Switching to accept_edits calls session/set_mode on live session and persists to SQLite.
	ch, cancel := r.hub.Subscribe(p.ID)
	defer cancel()
	_, updatedRep, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.ModeAcceptEdits, false, false)
	if err != nil {
		t.Fatalf("SetSessionMode(accept_edits): %v", err)
	}
	if updatedRep.CurrentMode != modes.ModeAcceptEdits || updatedRep.Enforcement != modes.EnforcementNative {
		t.Fatalf("unexpected report: %+v", updatedRep)
	}
	// Verify session.mode_updated SSE event was emitted.
	sawModeEv := false
	deadline := time.After(2 * time.Second)
	for !sawModeEv {
		select {
		case ev := <-ch:
			if ev.Type == events.SessionModeUpdated {
				var body map[string]any
				_ = json.Unmarshal(ev.Data, &body)
				if body["mode"] == modes.ModeAcceptEdits && body["enforcement"] == modes.EnforcementNative {
					sawModeEv = true
				}
			}
		case <-deadline:
			t.Fatal("timed out waiting for session.mode_updated SSE event")
		}
	}

	// Next turn confirms the live ACP agent is in acceptEdits.
	reply, _ = runSingleACPTurn(t, r, p.ID, "[mode]")
	if !strings.Contains(reply, "mode=acceptEdits") {
		t.Fatalf("expected ACP agent in mode=acceptEdits, got %q", reply)
	}

	// Unsolicited current_mode_update from agent mid-turn syncs SQLite and broadcasts session.mode_updated.
	ch2, cancel2 := r.hub.Subscribe(p.ID)
	defer cancel2()
	runSingleACPTurn(t, r, p.ID, "[emit-mode:plan]")
	sawSynced := false
	deadline2 := time.After(3 * time.Second)
	for !sawSynced {
		select {
		case ev := <-ch2:
			if ev.Type == events.SessionModeUpdated {
				var body map[string]any
				_ = json.Unmarshal(ev.Data, &body)
				if body["mode"] == modes.ModePlan {
					sawSynced = true
				}
			}
		case <-deadline2:
			t.Fatal("timed out waiting for current_mode_update SSE sync")
		}
	}
	repAfter, err := r.orch.SessionModes(context.Background(), p.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if repAfter.CurrentMode != modes.ModePlan {
		t.Fatalf("expected SQLite mode synced to plan, got %q", repAfter.CurrentMode)
	}
}

func TestModsToolPolicyEnforcementAcrossACP(t *testing.T) {
	modesDir := t.TempDir()
	st, err := modes.OpenStore(modesDir)
	if err != nil {
		t.Fatal(err)
	}
	// Create 3 canonical Mods: Reviewer, Docs writer (*.md), Test fixer (*_test.*).
	for _, spec := range []modes.ModeSpec{
		{
			ID:           "reviewer",
			Name:         "Reviewer",
			BaseMode:     modes.ModePlan,
			SystemPrompt: "Review only.",
			ToolPolicy: &modes.ToolPolicy{
				Allow: []modes.ToolPolicyEntry{{ToolKind: "read"}, {ToolKind: "search"}},
				Deny:  []modes.ToolPolicyEntry{{ToolKind: "write", Reason: "reviewer forbids writes"}, {ToolKind: "edit"}, {ToolKind: "exec", Reason: "reviewer forbids exec"}},
			},
		},
		{
			ID:       "docs-writer",
			Name:     "Docs Writer",
			BaseMode: modes.ModePlan,
			ToolPolicy: &modes.ToolPolicy{
				Allow: []modes.ToolPolicyEntry{
					{ToolKind: "read"},
					{ToolKind: "write", Paths: []string{"*.md"}},
					{ToolKind: "edit", Paths: []string{"*.md"}},
				},
				Deny: []modes.ToolPolicyEntry{
					{ToolKind: "exec", Reason: "docs writer forbids exec"},
				},
			},
		},
		{
			ID:       "test-fixer",
			Name:     "Test Fixer",
			BaseMode: modes.ModeDefault,
			ToolPolicy: &modes.ToolPolicy{
				Allow: []modes.ToolPolicyEntry{
					{ToolKind: "read"},
					{ToolKind: "write", Paths: []string{"*_test.*"}},
					{ToolKind: "edit", Paths: []string{"*_test.*"}},
					{ToolKind: "exec"},
				},
				Deny: []modes.ToolPolicyEntry{
					{ToolKind: "write", Reason: "test fixer only writes test files"},
					{ToolKind: "edit", Reason: "test fixer only edits test files"},
				},
			},
		},
	} {
		if _, err := st.Create(spec); err != nil {
			t.Fatal(err)
		}
	}

	ag := fakeAgent("acp-mods", true)
	r := newACPRigOpts(t, mockllm.New(0), func(o *orchestrator.Options) {
		o.Modes = st
	}, ag)

	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, "README.md"), []byte("# doc\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pid := createACPProject(t, r, "mods-acp", folder, plugins.ACPPrefix+"acp-mods")
	p := struct{ ID string }{ID: pid}

	// 1. Reviewer: allows read, blocks write and terminal exec.
	if _, _, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.QualifiedLocalID("reviewer"), false, false); err != nil {
		t.Fatal(err)
	}
	reply, _ := runSingleACPTurn(t, r, p.ID, "[fsread:README.md]")
	if !strings.Contains(reply, "fsread ok") {
		t.Fatalf("reviewer should allow read, got %q", reply)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[fswrite-path:app.go|package main]")
	if !strings.Contains(reply, "reviewer forbids writes") {
		t.Fatalf("reviewer should block write, got %q", reply)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[term:echo hi]")
	if !strings.Contains(reply, "reviewer forbids exec") {
		t.Fatalf("reviewer should block terminal, got %q", reply)
	}

	// 2. Docs writer (baseMode=plan, allow write *.md): allows docs/guide.md, blocks app.go (falls back to plan read-only).
	if _, _, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.QualifiedLocalID("docs-writer"), false, false); err != nil {
		t.Fatal(err)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[fswrite-path:docs/guide.md|# Guide]")
	if !strings.Contains(reply, "fswrite ok") {
		t.Fatalf("docs-writer should allow *.md write, got %q", reply)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[fswrite-path:app.go|package main]")
	if !strings.Contains(reply, "fswrite refused") {
		t.Fatalf("docs-writer should refuse non-.md write via baseMode=plan, got %q", reply)
	}

	// 3. Test fixer (baseMode=default, allow write/edit *_test.* + allow exec, deny other writes):
	if _, _, err := r.orch.SetSessionMode(context.Background(), p.ID, "", modes.QualifiedLocalID("test-fixer"), false, false); err != nil {
		t.Fatal(err)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[fswrite-path:pkg/foo_test.go|package pkg]")
	if !strings.Contains(reply, "fswrite ok") {
		t.Fatalf("test-fixer should allow *_test.* write without approval, got %q", reply)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[fswrite-path:pkg/foo.go|package pkg]")
	if !strings.Contains(reply, "test fixer only writes test files") {
		t.Fatalf("test-fixer should deny non-test write, got %q", reply)
	}
	reply, _ = runSingleACPTurn(t, r, p.ID, "[term:echo tests-ok]")
	if !strings.Contains(reply, "tests-ok") {
		t.Fatalf("test-fixer should allow exec without approval, got %q", reply)
	}
}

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
