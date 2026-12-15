package orchestrator_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func fbFakeAgent(t *testing.T, id, label, logPath string, env map[string]string) plugins.Agent {
	t.Helper()
	a := fakeAgent(id, true)
	a.Label = label
	a.Launch.Env[fakeacp.EnvRequestLog] = logPath
	for k, v := range env {
		a.Launch.Env[k] = v
	}
	return a
}

func readLogLines(t *testing.T, logPath string) []string {
	t.Helper()
	b, err := os.ReadFile(logPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l != "" {
			lines = append(lines, l)
		}
	}
	return lines
}

func countMethod(lines []string, prefix string) int {
	n := 0
	for _, l := range lines {
		if l == prefix || strings.HasPrefix(l, prefix+" ") {
			n++
		}
	}
	return n
}

func setupFallbackRig(t *testing.T, mut func(*orchestrator.Options), agents ...plugins.Agent) *rig {
	t.Helper()
	r := newACPRigOpts(t, mockllm.New(0), mut, agents...)
	r.svc = r.svcWithAgents(t, agents...)
	return r
}

func createFallbackProject(t *testing.T, r *rig, orch string, fallback []string) string {
	t.Helper()
	name := "fb-test"
	p, err := r.svc.Create(context.Background(), project.Input{
		Name:    &name,
		Folders: &[]project.FolderInput{{Path: t.TempDir()}},
		Models: &config.Models{
			Orchestrator:  orch,
			LimitFallback: fallback,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return p.ID
}

func TestLimitFallbackSwitchesAgentAndEmitsNoticeAndRecap(t *testing.T) {
	logs := t.TempDir()
	log1 := filepath.Join(logs, "fake.log")
	log2 := filepath.Join(logs, "fake2.log")

	var mu sync.Mutex
	var gotReset *time.Time
	a1 := fbFakeAgent(t, "fake", "Fake One", log1, nil)
	a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
	r := setupFallbackRig(t, func(o *orchestrator.Options) {
		o.OnAgentLimit = func(agentID string, resetsAt *time.Time, reached bool) {
			if agentID == "fake" && reached && resetsAt != nil {
				mu.Lock()
				cp := *resetsAt
				gotReset = &cp
				mu.Unlock()
			}
		}
	}, a1, a2)
	pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

	// Seed an earlier exchange so fallback gets conversation recap alongside handoff.
	db, err := r.store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	orch, err := db.Orchestrator(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range []struct{ role, text string }{
		{"user", "earlier request about auth"},
		{"assistant", "earlier reply about auth"},
	} {
		b, _ := json.Marshal([]map[string]any{{"type": "text", "text": msg.text}})
		if _, err := db.AppendMessage(context.Background(), orch.ID, msg.role, b); err != nil {
			t.Fatal(err)
		}
	}

	got := r.runCollect(t, pid, "[limit:rpc] [echo] continue work", nil)
	if got.status != "completed" {
		t.Fatalf("status = %s, finished = %+v", got.status, got.of(events.TurnFinished))
	}

	l1 := readLogLines(t, log1)
	l2 := readLogLines(t, log2)
	if countMethod(l1, "session/prompt") != 1 {
		t.Fatalf("fake.log prompts = %d (%v), want 1", countMethod(l1, "session/prompt"), l1)
	}
	if countMethod(l2, "session/new") != 1 || countMethod(l2, "session/load") != 0 || countMethod(l2, "session/prompt") != 1 {
		t.Fatalf("fake@two.log = %v, want 1 session/new, 0 session/load, 1 session/prompt", l2)
	}

	echoed := r.echoOf(t, pid, got)
	for _, want := range []string{"[Octo handoff:", "Fake One", "earlier request about auth", "continue work"} {
		if !strings.Contains(echoed, want) {
			t.Fatalf("echoed prompt missing %q: %q", want, echoed)
		}
	}

	fin := got.of(events.TurnFinished)
	if len(fin) != 1 {
		t.Fatalf("turn.finished events = %d", len(fin))
	}
	notice, _ := fin[0]["notice"].(map[string]any)
	if notice == nil {
		t.Fatalf("notice = %+v, want non-nil notice map", fin[0]["notice"])
	}
	msg, _ := notice["message"].(string)
	hint, _ := notice["hint"].(string)
	mu.Lock()
	reset := gotReset
	mu.Unlock()
	if !strings.Contains(msg, "Fake One reached its usage limit") || !strings.Contains(msg, "Continued on Fake Two.") {
		t.Fatalf("notice message = %q, want both labels", msg)
	}
	if reset == nil || !strings.Contains(msg, "(resets "+reset.Local().Format("15:04")+")") {
		t.Fatalf("notice message = %q, want reset time from %v", msg, reset)
	}
	if !strings.Contains(hint, "When a limit is reached") {
		t.Fatalf("notice hint = %q", hint)
	}

	proj, err := r.svc.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	if proj.Models.Orchestrator != "acp:fake" {
		t.Fatalf("project model mutated to %q, want acp:fake", proj.Models.Orchestrator)
	}
	agents := r.agents(t, pid)
	if len(agents) == 0 || agents[0].Model != "acp:fake@two" {
		t.Fatalf("orchestrator agent model = %+v, want acp:fake@two", agents)
	}
}

func TestLimitFallbackEmptyPreservesOldLimitError(t *testing.T) {
	logs := t.TempDir()
	log1 := filepath.Join(logs, "fake.log")
	log2 := filepath.Join(logs, "fake2.log")
	a1 := fbFakeAgent(t, "fake", "Fake One", log1, nil)
	a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
	r := setupFallbackRig(t, nil, a1, a2)
	pid := createFallbackProject(t, r, "acp:fake", nil)

	got := r.runCollect(t, pid, "[limit:rpc] hi", nil)
	if got.status != "failed" {
		t.Fatalf("status = %s, want failed", got.status)
	}
	fin := got.of(events.TurnFinished)[0]
	if fin["action"] != string(usererr.ActionSwitchAccount) {
		t.Fatalf("turn.finished = %+v, want action %s", fin, usererr.ActionSwitchAccount)
	}
	x := onlyExchange(t, r, pid)
	if x.Error == nil || x.Error.Code != usererr.CodeAgentLimitReached {
		t.Fatalf("exchange = %+v, want error code %s", x, usererr.CodeAgentLimitReached)
	}
	if got2 := readLogLines(t, log2); countMethod(got2, "session/prompt") != 0 {
		t.Fatalf("fallback received prompts when disabled: %v", got2)
	}
}

func TestLimitFallbackDoesNotTriggerOnTransientRateLimit(t *testing.T) {
	logs := t.TempDir()
	log2 := filepath.Join(logs, "fake2.log")
	a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), nil)
	a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
	r := setupFallbackRig(t, nil, a1, a2)
	pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

	got := r.runCollect(t, pid, "[limit:agent_error] hi", nil)
	if got.status != "failed" {
		t.Fatalf("status = %s, want failed", got.status)
	}
	if got2 := readLogLines(t, log2); countMethod(got2, "session/prompt") != 0 {
		t.Fatalf("fallback ran on transient limit: %v", got2)
	}
}

func TestLimitFallbackDoesNotTriggerWhenCancelled(t *testing.T) {
	logs := t.TempDir()
	log2 := filepath.Join(logs, "fake2.log")
	a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), nil)
	a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
	r := setupFallbackRig(t, nil, a1, a2)
	pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

	got := r.runCollect(t, pid, "[hang]", func(ch <-chan events.Event) {
		deadline := time.After(20 * time.Second)
		for {
			select {
			case ev := <-ch:
				if ev.Type == events.MessageCreated && hangPID(ev.Data) > 0 {
					r.orch.Cancel(pid)
					return
				}
			case <-deadline:
				t.Fatal("hang tool call never appeared")
			}
		}
	})
	if got.status != "cancelled" {
		t.Fatalf("status = %s, want cancelled", got.status)
	}
	if got2 := readLogLines(t, log2); len(got2) != 0 {
		t.Fatalf("fallback touched on cancel: %v", got2)
	}
}

func TestLimitFallbackStopsWhenBudgetReached(t *testing.T) {
	t.Run("already exhausted before primary", func(t *testing.T) {
		logs := t.TempDir()
		log1 := filepath.Join(logs, "fake.log")
		log2 := filepath.Join(logs, "fake2.log")
		a1 := fbFakeAgent(t, "fake", "Fake One", log1, nil)
		a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
		r := setupFallbackRig(t, nil, a1, a2)
		pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})
		r.update(t, pid, budgetInput(0.01))

		db, err := r.store.Get(context.Background(), pid)
		if err != nil {
			t.Fatal(err)
		}
		orch, err := db.Orchestrator(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		spent := 0.05
		if _, err := db.RecordUsage(context.Background(), projectstore.UsageRecord{
			AgentID: orch.ID, Model: "acp:fake", Source: projectstore.SourceACP, CostUSD: &spent,
		}); err != nil {
			t.Fatal(err)
		}

		got := r.runCollect(t, pid, "[limit:rpc] hi", nil)
		if got.status != "failed" {
			t.Fatalf("status = %s, want failed", got.status)
		}
		x := onlyExchange(t, r, pid)
		if x.Error == nil || x.Error.Code != usererr.CodeBudgetReached {
			t.Fatalf("exchange = %+v, want error code %s", x, usererr.CodeBudgetReached)
		}
		if countMethod(readLogLines(t, log1), "session/prompt") != 0 || countMethod(readLogLines(t, log2), "session/prompt") != 0 {
			t.Fatalf("prompts ran despite exhausted budget: l1=%v l2=%v", readLogLines(t, log1), readLogLines(t, log2))
		}
	})

	t.Run("exhausted mid-turn before fallback", func(t *testing.T) {
		logs := t.TempDir()
		log1 := filepath.Join(logs, "fake.log")
		log2 := filepath.Join(logs, "fake2.log")
		a1 := fbFakeAgent(t, "fake", "Fake One", log1, nil)
		a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})

		var r *rig
		var pid string
		r = setupFallbackRig(t, func(o *orchestrator.Options) {
			o.OnAgentLimit = func(agentID string, _ *time.Time, reached bool) {
				if agentID != "fake" || !reached {
					return
				}
				db, err := r.store.Get(context.Background(), pid)
				if err != nil {
					t.Fatal(err)
				}
				orch, err := db.Orchestrator(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				spent := 0.05
				if _, err := db.RecordUsage(context.Background(), projectstore.UsageRecord{
					AgentID: orch.ID, Model: "acp:fake", Source: projectstore.SourceACP, CostUSD: &spent,
				}); err != nil {
					t.Fatal(err)
				}
			}
		}, a1, a2)
		pid = createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})
		r.update(t, pid, budgetInput(0.01))

		got := r.runCollect(t, pid, "[limit:rpc] hi", nil)
		if got.status != "failed" {
			t.Fatalf("status = %s, want failed", got.status)
		}
		x := onlyExchange(t, r, pid)
		if x.Error == nil || x.Error.Code != usererr.CodeBudgetReached {
			t.Fatalf("exchange = %+v, want error code %s", x, usererr.CodeBudgetReached)
		}
		if details, _ := got.of(events.TurnFinished)[0]["details"].(string); strings.Contains(details, "Fallback tried") {
			t.Fatalf("unexpected fallback tried in details when budget stopped switch: %q", details)
		}
		if agents := r.agents(t, pid); len(agents) == 0 || agents[0].Model != "acp:fake" {
			t.Fatalf("orchestrator agent model = %+v, want acp:fake unchanged", agents)
		}
		if countMethod(readLogLines(t, log1), "session/prompt") != 1 {
			t.Fatalf("primary log = %v, want 1 prompt", readLogLines(t, log1))
		}
		if countMethod(readLogLines(t, log2), "session/prompt") != 0 {
			t.Fatalf("fallback prompt ran after budget ran out: %v", readLogLines(t, log2))
		}
	})
}

func TestLimitFallbackIgnoresLoginAndNonLimitFailures(t *testing.T) {
	t.Run("login failure", func(t *testing.T) {
		logs := t.TempDir()
		log2 := filepath.Join(logs, "fake2.log")
		a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), map[string]string{fakeacp.EnvAuth: "interactive"})
		a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
		r := setupFallbackRig(t, nil, a1, a2)
		pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

		got := r.runCollect(t, pid, "hi", nil)
		if got.status != "failed" {
			t.Fatalf("got status=%s finished=%+v", got.status, got.of(events.TurnFinished))
		}
		x := onlyExchange(t, r, pid)
		if x.Error == nil || x.Error.Code != usererr.CodeAgentNotLoggedIn {
			t.Fatalf("exchange = %+v, want error code %s", x, usererr.CodeAgentNotLoggedIn)
		}
		if len(readLogLines(t, log2)) != 0 {
			t.Fatalf("fallback ran on login failure: %v", readLogLines(t, log2))
		}
	})

	t.Run("non-limit failure", func(t *testing.T) {
		logs := t.TempDir()
		log2 := filepath.Join(logs, "fake2.log")
		a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), nil)
		a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
		r := setupFallbackRig(t, nil, a1, a2)
		pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

		got := r.runCollect(t, pid, "[refuse] hi", nil)
		if got.status != "failed" {
			t.Fatalf("status = %s, want failed", got.status)
		}
		if len(readLogLines(t, log2)) != 0 {
			t.Fatalf("fallback ran on [refuse]: %v", readLogLines(t, log2))
		}
	})
}

func TestLimitFallbackEnforcesHopCapAndIncludesTriedDetails(t *testing.T) {
	logs := t.TempDir()
	log1 := filepath.Join(logs, "fb1.log")
	log2 := filepath.Join(logs, "fb2.log")
	log3 := filepath.Join(logs, "fb3.log")
	log4 := filepath.Join(logs, "fb4.log")

	agents := []plugins.Agent{
		fbFakeAgent(t, "fake", "Primary", filepath.Join(logs, "primary.log"), nil),
		fbFakeAgent(t, "fb1", "Fallback One", log1, nil),
		fbFakeAgent(t, "fb2", "Fallback Two", log2, nil),
		fbFakeAgent(t, "fb3", "Fallback Three", log3, nil),
		fbFakeAgent(t, "fb4", "Fallback Four", log4, map[string]string{fakeacp.EnvIgnoreLimit: "1"}),
	}
	r := setupFallbackRig(t, nil, agents...)
	pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fb1", "acp:fb2", "acp:fb3", "acp:fb4"})

	got := r.runCollect(t, pid, "[limit:rpc] go", nil)
	if got.status != "failed" {
		t.Fatalf("status = %s, want failed", got.status)
	}
	for name, lp := range map[string]string{"fb1": log1, "fb2": log2, "fb3": log3} {
		if c := countMethod(readLogLines(t, lp), "session/prompt"); c != 1 {
			t.Fatalf("%s prompts = %d, want 1", name, c)
		}
	}
	if c := countMethod(readLogLines(t, log4), "session/prompt"); c != 0 {
		t.Fatalf("fb4 exceeded max 3 fallback hops: %v", readLogLines(t, log4))
	}
	details, _ := got.of(events.TurnFinished)[0]["details"].(string)
	if !strings.Contains(details, "Fallback tried: Fallback One, Fallback Two, Fallback Three.") {
		t.Fatalf("details = %q, want Fallback tried list", details)
	}
}

func TestLimitFallbackSkipsAlreadyFlaggedLimitedCandidate(t *testing.T) {
	logs := t.TempDir()
	logPrimary := filepath.Join(logs, "primary.log")
	log1 := filepath.Join(logs, "fb1.log")
	log2 := filepath.Join(logs, "fb2.log")

	var mu sync.Mutex
	limited := map[string]*plugins.LimitState{}
	future := time.Now().Add(2 * time.Hour)

	makeAgents := func() []plugins.Agent {
		a0 := fbFakeAgent(t, "fake", "Primary", logPrimary, nil)
		a1 := fbFakeAgent(t, "fb1", "Fallback One", log1, nil)
		a2 := fbFakeAgent(t, "fb2", "Fallback Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
		mu.Lock()
		for _, ag := range []*plugins.Agent{&a0, &a1, &a2} {
			if st := limited[ag.ID]; st != nil {
				cp := *st
				ag.Limit = &cp
			}
		}
		mu.Unlock()
		return []plugins.Agent{a0, a1, a2}
	}

	r := setupFallbackRig(t, func(o *orchestrator.Options) {
		o.AgentSource = makeAgents
		o.OnAgentLimit = func(agentID string, resetsAt *time.Time, reached bool) {
			mu.Lock()
			defer mu.Unlock()
			if reached {
				rt := future
				if resetsAt != nil {
					rt = *resetsAt
				}
				limited[agentID] = &plugins.LimitState{ReachedAt: time.Now(), ResetsAt: &rt}
			} else {
				delete(limited, agentID)
			}
		}
	}, makeAgents()...)

	p1 := createFallbackProject(t, r, "acp:fb1", nil)
	if got := r.runCollect(t, p1, "[limit:rpc] turn1", nil); got.status != "failed" {
		t.Fatalf("turn 1 = %s, want failed", got.status)
	}
	if countMethod(readLogLines(t, log1), "session/prompt") != 1 {
		t.Fatalf("fb1 log after turn 1 = %v", readLogLines(t, log1))
	}

	p2 := createFallbackProject(t, r, "acp:fake", []string{"acp:fb1", "acp:fb2"})
	got2 := r.runCollect(t, p2, "[limit:rpc] [echo] turn2", nil)
	if got2.status != "completed" {
		t.Fatalf("turn 2 = %s, finished = %+v", got2.status, got2.of(events.TurnFinished))
	}
	if countMethod(readLogLines(t, log1), "session/prompt") != 1 {
		t.Fatalf("flagged fb1 was invoked again: %v", readLogLines(t, log1))
	}
	if countMethod(readLogLines(t, log2), "session/prompt") != 1 {
		t.Fatalf("fb2 log = %v, want 1 prompt", readLogLines(t, log2))
	}
	if echoed := r.echoOf(t, p2, got2); !strings.Contains(echoed, "turn2") {
		t.Fatalf("echo = %q", echoed)
	}
}

func TestLimitFallbackPreservesTurnModeWithoutElevating(t *testing.T) {
	logs := t.TempDir()
	a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), map[string]string{
		fakeacp.EnvModes:          "1",
		fakeacp.EnvUniqueSessions: "1",
	})
	a2 := fbFakeAgent(t, "fake@two", "Fake Two", filepath.Join(logs, "fake2.log"), map[string]string{
		fakeacp.EnvModes:          "1",
		fakeacp.EnvUniqueSessions: "1",
		fakeacp.EnvIgnoreLimit:    "1",
	})
	r := setupFallbackRig(t, nil, a1, a2)
	pid := createFallbackProject(t, r, "acp:fake", []string{"acp:fake@two"})

	for _, tc := range []struct{ mode, want string }{
		{projectstore.ModeAsk, "mode=ask"},
		{projectstore.ModePlan, "mode=plan"},
	} {
		if st := r.runWith(t, pid, "[limit:rpc] [mode] check", orchestrator.StartOpts{Mode: tc.mode}); st != "completed" {
			t.Fatalf("%s: status = %s", tc.mode, st)
		}
		got := r.lastOrchestratorText(t, pid)
		if !strings.Contains(got, tc.want) || strings.Contains(got, "mode=default") {
			t.Fatalf("%s: text = %q, want %q and not mode=default", tc.mode, got, tc.want)
		}
	}
}

func TestLimitFallbackSkipsUnconfiguredOpenCodeAndFallsBackToBuiltin(t *testing.T) {
	t.Run("skips opencode and succeeds on built-in", func(t *testing.T) {
		logs := t.TempDir()
		a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), nil)
		r := setupFallbackRig(t, nil, a1)
		pid := createFallbackProject(t, r, "acp:fake", []string{
			"opencode:claude-sonnet-4-5",
			config.BuiltinModels().Orchestrator,
		})

		got := r.runCollect(t, pid, "[limit:rpc] explain briefly", nil)
		if got.status != "completed" {
			t.Fatalf("status = %s, finished = %+v", got.status, got.of(events.TurnFinished))
		}
		agents := r.agents(t, pid)
		if agents[0].Model != config.BuiltinModels().Orchestrator {
			t.Fatalf("agent model = %q, want %q", agents[0].Model, config.BuiltinModels().Orchestrator)
		}
		notice, _ := got.of(events.TurnFinished)[0]["notice"].(map[string]any)
		if notice == nil {
			t.Fatalf("notice = %+v, want non-nil notice", got.of(events.TurnFinished)[0]["notice"])
		}
		msg, _ := notice["message"].(string)
		hint, _ := notice["hint"].(string)
		if !strings.Contains(msg, "Fake One reached its usage limit") || !strings.Contains(msg, "Continued on "+config.BuiltinModels().Orchestrator) {
			t.Fatalf("notice message = %q", msg)
		}
		if !strings.Contains(hint, "When a limit is reached") {
			t.Fatalf("notice hint = %q", hint)
		}
	})

	t.Run("unconfigured opencode alone explains skip without secrets", func(t *testing.T) {
		logs := t.TempDir()
		a1 := fbFakeAgent(t, "fake", "Fake One", filepath.Join(logs, "fake.log"), nil)
		r := setupFallbackRig(t, func(o *orchestrator.Options) {
			o.BuiltinUnavailable = config.NoBuiltinLoopMessage
		}, a1)
		pid := createFallbackProject(t, r, "acp:fake", []string{"opencode:claude-sonnet-4-5"})

		got := r.runCollect(t, pid, "[limit:rpc] hi", nil)
		if got.status != "failed" {
			t.Fatalf("status = %s, want failed", got.status)
		}
		details, _ := got.of(events.TurnFinished)[0]["details"].(string)
		if !strings.Contains(details, "OpenCode API (claude-sonnet-4-5)") || !strings.Contains(details, "no API key configured") {
			t.Fatalf("details = %q", details)
		}
	})
}

func TestLimitFallbackProactivelySkipsLimitedPrimaryOnNextTurn(t *testing.T) {
	logs := t.TempDir()
	log1 := filepath.Join(logs, "fake.log")
	log2 := filepath.Join(logs, "fake2.log")

	var mu sync.Mutex
	limited := map[string]*plugins.LimitState{}
	future := time.Now().Add(2 * time.Hour)

	makeAgents := func() []plugins.Agent {
		a1 := fbFakeAgent(t, "fake", "Fake One", log1, nil)
		a2 := fbFakeAgent(t, "fake@two", "Fake Two", log2, map[string]string{fakeacp.EnvIgnoreLimit: "1"})
		mu.Lock()
		for _, ag := range []*plugins.Agent{&a1, &a2} {
			if st := limited[ag.ID]; st != nil {
				cp := *st
				ag.Limit = &cp
			}
		}
		mu.Unlock()
		return []plugins.Agent{a1, a2}
	}

	r := setupFallbackRig(t, func(o *orchestrator.Options) {
		o.AgentSource = makeAgents
		o.OnAgentLimit = func(agentID string, resetsAt *time.Time, reached bool) {
			mu.Lock()
			defer mu.Unlock()
			if reached {
				rt := future
				if resetsAt != nil {
					rt = *resetsAt
				}
				limited[agentID] = &plugins.LimitState{ReachedAt: time.Now(), ResetsAt: &rt}
			} else {
				delete(limited, agentID)
			}
		}
	}, makeAgents()...)

	// Turn 1 runs primary without fallback configured, recording future ResetsAt in AgentSource.
	pid := createFallbackProject(t, r, "acp:fake", nil)
	if got1 := r.runCollect(t, pid, "[limit:rpc] first", nil); got1.status != "failed" {
		t.Fatalf("turn 1 = %s, want failed", got1.status)
	}
	if countMethod(readLogLines(t, log1), "session/prompt") != 1 {
		t.Fatalf("turn 1 log = %v, want 1 prompt", readLogLines(t, log1))
	}

	// Enable limit_fallback for Turn 2: limited primary is skipped proactively before spawning.
	r.update(t, pid, project.Input{Models: &config.Models{
		Orchestrator:  "acp:fake",
		LimitFallback: []string{"acp:fake@two"},
	}})
	got2 := r.runCollect(t, pid, "second [echo]", nil)
	if got2.status != "completed" {
		t.Fatalf("turn 2 = %s, finished = %+v", got2.status, got2.of(events.TurnFinished))
	}
	if countMethod(readLogLines(t, log1), "session/prompt") != 1 {
		t.Fatalf("limited primary ran on turn 2 instead of being proactively skipped: %v", readLogLines(t, log1))
	}
	if countMethod(readLogLines(t, log2), "session/prompt") != 1 {
		t.Fatalf("fallback log = %v, want 1 prompt", readLogLines(t, log2))
	}
	echoed := r.echoOf(t, pid, got2)
	if !strings.Contains(echoed, "second [echo]") || strings.Contains(echoed, "stopped part way") || strings.Contains(echoed, "partial edits") {
		t.Fatalf("proactive skip echoed unexpected handoff/prompt: %q", echoed)
	}
	notice, _ := got2.of(events.TurnFinished)[0]["notice"].(map[string]any)
	if notice == nil {
		t.Fatalf("turn 2 notice = %+v, want non-nil notice", got2.of(events.TurnFinished)[0]["notice"])
	}
	msg, _ := notice["message"].(string)
	hint, _ := notice["hint"].(string)
	if !strings.Contains(msg, "Fake One reached its usage limit") || !strings.Contains(msg, "Continued on Fake Two.") {
		t.Fatalf("turn 2 notice message = %q", msg)
	}
	if !strings.Contains(hint, "When a limit is reached") {
		t.Fatalf("turn 2 notice hint = %q", hint)
	}
}
