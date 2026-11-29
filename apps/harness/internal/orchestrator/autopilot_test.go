package orchestrator_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func systemText(raw json.RawMessage) string {
	var blocks []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil && len(blocks) > 0 {
		var b strings.Builder
		for _, blk := range blocks {
			b.WriteString(blk.Text)
		}
		return b.String()
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return string(raw)
}

func isJudgeReq(req fakeReq) bool {
	return strings.Contains(systemText(req.System), "You are the Autopilot Judge")
}

type finishedPayload struct {
	Status string `json:"status"`
	Notice *struct {
		Message string `json:"message"`
		Hint    string `json:"hint"`
		Details string `json:"details"`
	} `json:"notice"`
}

func waitFinishedCount(t *testing.T, ch <-chan events.Event, want int) []finishedPayload {
	t.Helper()
	var out []finishedPayload
	deadline := time.After(25 * time.Second)
	for len(out) < want {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatalf("event stream closed after %d turn.finished events, want %d", len(out), want)
			}
			if ev.Type == events.TurnFinished {
				var p finishedPayload
				if err := json.Unmarshal(ev.Data, &p); err != nil {
					t.Fatal(err)
				}
				out = append(out, p)
			}
		case <-deadline:
			t.Fatalf("timed out after %d turn.finished events, want %d", len(out), want)
		}
	}
	return out
}

func TestAutopilotTurnContinueThenDone(t *testing.T) {
	var orchCalls, judgeCalls atomic.Int32
	var judgeSawTools atomic.Bool
	var judgeSawReq atomic.Bool

	r := newRig(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			if len(req.Tools) > 0 {
				judgeSawTools.Store(true)
			}
			if strings.Contains(string(req.Msgs[0]), "Build feature X") {
				judgeSawReq.Store(true)
			}
			if judgeCalls.Add(1) == 1 {
				respond(w, "end_turn", textBlock(`{"action":"continue","message":"Use SQLite and implement it now.","reason":"answered agent question"}`))
				return
			}
			respond(w, "end_turn", textBlock(`{"action":"done","message":"","reason":"feature X implemented and verified"}`))
			return
		}
		if orchCalls.Add(1) == 1 {
			respond(w, "end_turn", textBlock("Should I use SQLite or Postgres for feature X?"))
			return
		}
		respond(w, "end_turn", textBlock("Implemented feature X with SQLite and all tests pass."))
	}))
	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), pid, "Build feature X with SQLite", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 2)
	waitTurn(t, r, pid)

	if fin[0].Status != "completed" || fin[1].Status != "completed" {
		t.Fatalf("statuses = %+v, want both completed", fin)
	}
	if fin[0].Notice != nil || fin[1].Notice != nil {
		t.Fatalf("unexpected notices: %+v", fin)
	}
	if judgeSawTools.Load() {
		t.Fatal("judge LLM request received tools; expected zero tools")
	}
	if !judgeSawReq.Load() {
		t.Fatal("judge LLM request did not receive original user requirement")
	}
	if orchCalls.Load() != 2 || judgeCalls.Load() != 2 {
		t.Fatalf("calls: orch=%d judge=%d, want 2 and 2", orchCalls.Load(), judgeCalls.Load())
	}

	db, err := r.store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	orch, _ := db.Orchestrator(context.Background())
	msgs, err := db.Messages(context.Background(), orch.ID)
	if err != nil {
		t.Fatal(err)
	}
	var autopilotMsgs int
	for _, m := range msgs {
		if m.Role == "user" && m.Command == orchestrator.AutopilotCommand {
			autopilotMsgs++
		}
	}
	if autopilotMsgs != 1 {
		t.Fatalf("autopilot-authored user messages = %d, want 1", autopilotMsgs)
	}
}

func TestAutopilotAutoAnswersNonSecretInput(t *testing.T) {
	var judgeSawTools atomic.Bool
	var toolResultSeen atomic.Value

	r := newRig(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			if len(req.Tools) > 0 {
				judgeSawTools.Store(true)
			}
			body := string(req.Msgs[0])
			if strings.Contains(body, "Open request_input form:") {
				respond(w, "end_turn", textBlock(`{"action":"submit","values":{"db":"postgres"},"reason":"user requested postgres"}`))
				return
			}
			respond(w, "end_turn", textBlock(`{"action":"done","message":"","reason":"done"}`))
			return
		}
		last := string(req.Msgs[len(req.Msgs)-1])
		if strings.Contains(last, `"type":"tool_result"`) {
			toolResultSeen.Store(last)
			respond(w, "end_turn", textBlock("Configured Postgres."))
			return
		}
		respond(w, "tool_use", `{"type":"tool_use","id":"call_in1","name":"request_input","input":{"title":"Choose database","fields":[{"id":"db","label":"Database","kind":"select","options":["postgres","sqlite"],"required":true}]}}`)
	}))
	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), pid, "Set up the database with postgres", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 1)
	waitTurn(t, r, pid)

	if fin[0].Status != "completed" {
		t.Fatalf("status = %s, want completed", fin[0].Status)
	}
	if judgeSawTools.Load() {
		t.Fatal("input judge call received tools")
	}
	if got := r.orch.Inputs(pid); len(got) != 0 {
		t.Fatalf("expected 0 open human forms, got %d", len(got))
	}
	seen, _ := toolResultSeen.Load().(string)
	if !strings.Contains(seen, `\"status\":\"submitted\"`) || !strings.Contains(seen, `\"postgres\"`) {
		t.Fatalf("orchestrator did not receive submitted postgres answer; got: %s", seen)
	}
}

func TestAutopilotEscalatesSecretInput(t *testing.T) {
	var inputJudgeCalled atomic.Bool

	r := newRig(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			if strings.Contains(string(req.Msgs[0]), "Open request_input form:") {
				inputJudgeCalled.Store(true)
			}
			respond(w, "end_turn", textBlock(`{"action":"done","message":"","reason":"done"}`))
			return
		}
		last := string(req.Msgs[len(req.Msgs)-1])
		if strings.Contains(last, `"type":"tool_result"`) {
			respond(w, "end_turn", textBlock("Saved secret."))
			return
		}
		respond(w, "tool_use", `{"type":"tool_use","id":"call_sec1","name":"request_input","input":{"title":"API key","fields":[{"id":"token","label":"Token","kind":"secret","required":true}]}}`)
	}))
	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), pid, "Configure API key", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}

	// Wait for the human input form to open.
	var formID string
	deadline := time.After(10 * time.Second)
	for formID == "" {
		select {
		case ev := <-ch:
			if ev.Type == "input.requested" {
				var p struct {
					Input struct {
						ID string `json:"id"`
					} `json:"input"`
				}
				_ = json.Unmarshal(ev.Data, &p)
				formID = p.Input.ID
			}
		case <-deadline:
			t.Fatal("secret request_input form never opened for human")
		}
	}
	if inputJudgeCalled.Load() {
		t.Fatal("judge was invoked on a secret/password form; must always escalate directly to human")
	}
	if err := r.orch.SubmitInput(pid, formID, inputs.Answer{Values: map[string]any{"token": "s3cr3t"}}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 1)
	waitTurn(t, r, pid)
	if fin[0].Status != "completed" {
		t.Fatalf("status = %s, want completed", fin[0].Status)
	}
}

func TestAutopilotEscalatesOnJudgeDecision(t *testing.T) {
	r := newRig(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			respond(w, "end_turn", textBlock(`{"action":"escalate","message":"","reason":"Requires human confirmation before deleting production data."}`))
			return
		}
		respond(w, "end_turn", textBlock("Ready to drop the production database. Should I proceed?"))
	}))
	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), pid, "Clean up prod", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 1)
	waitTurn(t, r, pid)

	if fin[0].Status != "completed" {
		t.Fatalf("status = %s, want completed", fin[0].Status)
	}
	want := usererr.AutopilotEscalated("Requires human confirmation before deleting production data.")
	if fin[0].Notice == nil || fin[0].Notice.Message != want.Message || !strings.Contains(fin[0].Notice.Details, "deleting production data") {
		t.Fatalf("notice = %+v, want message %q with escalation details", fin[0].Notice, want.Message)
	}
}

func TestAutopilotMaxStepsPauseAndHumanReset(t *testing.T) {
	var orchCalls atomic.Int32
	r := newRigWith(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			respond(w, "end_turn", textBlock(`{"action":"continue","message":"Keep working.","reason":"more to do"}`))
			return
		}
		orchCalls.Add(1)
		respond(w, "end_turn", textBlock("Did a step."))
	}), orchestrator.Options{AutopilotMaxSteps: 1})

	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	// Turn 1 -> judge continues (step 1 of 1) -> Turn 2 -> step cap reached -> paused notice.
	if _, err := r.orch.StartWith(context.Background(), pid, "Do work", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 2)
	waitTurn(t, r, pid)

	wantPaused := usererr.AutopilotPaused(1)
	if fin[1].Notice == nil || fin[1].Notice.Message != wantPaused.Message {
		t.Fatalf("second turn notice = %+v, want %q", fin[1].Notice, wantPaused.Message)
	}
	if orchCalls.Load() != 2 {
		t.Fatalf("orchCalls = %d, want 2", orchCalls.Load())
	}

	// Sending a new human message resets the counter, permitting another follow-up step.
	if _, err := r.orch.StartWith(context.Background(), pid, "Continue from here", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin2 := waitFinishedCount(t, ch, 2)
	waitTurn(t, r, pid)
	if fin2[1].Notice == nil || fin2[1].Notice.Message != wantPaused.Message {
		t.Fatalf("after human reset, second turn notice = %+v, want %q", fin2[1].Notice, wantPaused.Message)
	}
	if orchCalls.Load() != 4 {
		t.Fatalf("orchCalls after reset = %d, want 4", orchCalls.Load())
	}
}

func TestAutopilotHumanQueuePreempts(t *testing.T) {
	turn1Started := make(chan struct{})
	releaseTurn1 := make(chan struct{})
	var once sync.Once
	var judgeCalls atomic.Int32
	var seenPrompts []string
	var mu sync.Mutex

	r := newRig(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		if isJudgeReq(req) {
			judgeCalls.Add(1)
			respond(w, "end_turn", textBlock(`{"action":"continue","message":"Autopilot msg","reason":"keep going"}`))
			return
		}
		last := string(req.Msgs[len(req.Msgs)-1])
		mu.Lock()
		seenPrompts = append(seenPrompts, last)
		n := len(seenPrompts)
		mu.Unlock()
		if n == 1 {
			once.Do(func() { close(turn1Started) })
			<-releaseTurn1
			respond(w, "end_turn", textBlock("First reply"))
			return
		}
		respond(w, "end_turn", textBlock("Handled human queued message"))
	}))
	pid := r.project(t, 1)
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), pid, "Initial task", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	<-turn1Started
	// Enqueue a human message in Agent mode while turn 1 runs.
	if _, queued, err := r.orch.SubmitMode(context.Background(), pid, "Human override", projectstore.ModeAgent); err != nil || queued == nil {
		t.Fatalf("SubmitMode err=%v queued=%v, want queued message", err, queued)
	}
	close(releaseTurn1)

	fin := waitFinishedCount(t, ch, 2)
	waitTurn(t, r, pid)
	if fin[0].Status != "completed" || fin[1].Status != "completed" {
		t.Fatalf("statuses = %+v, want both completed", fin)
	}
	if judgeCalls.Load() != 0 {
		t.Fatalf("judgeCalls = %d, want 0 (human queue should preempt Autopilot judge)", judgeCalls.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenPrompts) != 2 || !strings.Contains(seenPrompts[1], "Human override") {
		t.Fatalf("second turn prompt = %v, want Human override", seenPrompts)
	}
}

func TestAutopilotACPFallbackNoAPIKey(t *testing.T) {
	reqLog := filepath.Join(t.TempDir(), "acp.log")
	agent := fakeAgent("fake", true)
	agent.Launch.Env[fakeacp.EnvUniqueSessions] = "1"
	agent.Launch.Env[fakeacp.EnvModes] = "1"
	agent.Launch.Env[fakeacp.EnvRequestLog] = reqLog

	up := &upstreamCounter{}
	r := newRigWith(t, up, orchestrator.Options{
		Agents:             []plugins.Agent{agent},
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
	})
	dir := t.TempDir()
	name := "acp-autopilot"
	models := config.DefaultModels()
	models.Orchestrator = "acp:fake"
	p, err := r.svcWithAgents(t, agent).Create(context.Background(), project.Input{
		Name:    &name,
		Folders: &[]project.FolderInput{{Path: dir}},
		Models:  &models,
	})
	if err != nil {
		t.Fatal(err)
	}
	ch, cancel := r.hub.Subscribe(p.ID)
	defer cancel()

	if _, err := r.orch.StartWith(context.Background(), p.ID, "Implement feature Y", orchestrator.StartOpts{Mode: projectstore.ModeAutopilot}); err != nil {
		t.Fatal(err)
	}
	fin := waitFinishedCount(t, ch, 2)
	waitTurn(t, r, p.ID)

	if fin[0].Status != "completed" || fin[1].Status != "completed" {
		t.Fatalf("ACP autopilot statuses = %+v, want both completed", fin)
	}
	if up.n.Load() != 0 {
		t.Fatalf("built-in HTTP requests = %d, want 0", up.n.Load())
	}
	logRaw, err := os.ReadFile(reqLog)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logRaw), "mcp=0") {
		t.Fatalf("expected ephemeral ACP judge session with mcp=0 in request log:\n%s", string(logRaw))
	}
	db, err := r.store.Get(context.Background(), p.ID)
	if err != nil {
		t.Fatal(err)
	}
	orch, _ := db.Orchestrator(context.Background())
	msgs, err := db.Messages(context.Background(), orch.ID)
	if err != nil {
		t.Fatal(err)
	}
	foundFollowUp := false
	for _, m := range msgs {
		if m.Role == "user" && m.Command == orchestrator.AutopilotCommand {
			foundFollowUp = true
		}
	}
	if !foundFollowUp {
		t.Fatalf("expected Autopilot follow-up message in ACP conversation; msgs=%+v", msgs)
	}
}

func TestAutopilotJudgeModelValidationAndAutoReset(t *testing.T) {
	agent := fakeAgent("fake", true)
	r := newRigWith(t, fakeLLM(func(w http.ResponseWriter, hr *http.Request, req fakeReq) {
		respond(w, "end_turn", textBlock("ok"))
	}), orchestrator.Options{Agents: []plugins.Agent{agent}})
	svc := r.svcWithAgents(t, agent)

	dir := t.TempDir()
	name := "judge-model"
	mode := projectstore.ModeAutopilot
	p, err := svc.Create(context.Background(), project.Input{
		Name:    &name,
		Mode:    &mode,
		Folders: &[]project.FolderInput{{Path: dir}},
		Models:  &config.Models{Judge: "balanced"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.Mode != projectstore.ModeAutopilot || p.Models.Judge != "balanced" {
		t.Fatalf("created project = (%q, %q), want (autopilot, balanced)", p.Mode, p.Models.Judge)
	}

	// Valid ACP judge ref succeeds.
	if p, err = svc.Update(context.Background(), p.ID, project.Input{Models: &config.Models{Judge: "acp:fake"}}); err != nil {
		t.Fatalf("valid acp judge failed: %v", err)
	}
	if p.Models.Judge != "acp:fake" {
		t.Fatalf("judge = %q, want acp:fake", p.Models.Judge)
	}

	// "auto" clears models.judge back to automatic ("").
	if p, err = svc.Update(context.Background(), p.ID, project.Input{Models: &config.Models{Judge: config.JudgeAuto}}); err != nil {
		t.Fatalf("auto reset failed: %v", err)
	}
	if p.Models.Judge != "" {
		t.Fatalf("judge after auto reset = %q, want empty", p.Models.Judge)
	}

	// Whitespace and unknown ACP refs are rejected.
	if _, err := svc.Update(context.Background(), p.ID, project.Input{Models: &config.Models{Judge: "bad model"}}); err == nil {
		t.Fatal("expected error for judge model with whitespace")
	}
	if _, err := svc.Update(context.Background(), p.ID, project.Input{Models: &config.Models{Judge: "acp:missing"}}); err == nil {
		t.Fatal("expected error for unknown ACP judge agent")
	}
}
