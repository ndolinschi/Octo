package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/permission"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/secrets"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

func newMiddlewareTestOrchestrator(t *testing.T, gate chan struct{}, bus *eventbus.Bus, pipe *middleware.Pipeline) (*Orchestrator, *projectstore.Store, *events.Hub, string, func() []byte) {
	t.Helper()
	llm := mockllm.New(0)
	var mu sync.Mutex
	var lastRaw []byte
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gate != nil {
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/messages" && r.Body != nil {
			body, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			mu.Lock()
			lastRaw = append([]byte(nil), body...)
			mu.Unlock()
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		llm.ServeHTTP(w, r)
	}))
	t.Cleanup(llmSrv.Close)
	getLastReq := func() []byte {
		mu.Lock()
		defer mu.Unlock()
		return append([]byte(nil), lastRaw...)
	}

	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	hub := events.NewHub()
	o := New(store, hub, nil, Options{
		Client:     anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:   8,
		Stream:     true,
		EventBus:   bus,
		Middleware: pipe,
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = o.Shutdown(ctx)
	})

	modelsJSON, _ := json.Marshal(config.DefaultModels())
	folder := t.TempDir()
	db, err := store.Create(context.Background(), projectstore.NewProject{
		Name: "mw-test", Folders: []projectstore.Folder{{Label: "app", Path: folder}},
		ModelsJSON:        string(modelsJSON),
		OrchestratorModel: config.DefaultModels().Orchestrator,
		Access:            projectstore.AccessFull,
	})
	if err != nil {
		t.Fatal(err)
	}
	return o, store, hub, db.ID(), getLastReq
}

func TestBeforeTurnPromptOverridesAndAfterTurnRewrite(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	if err := pipe.Register(middleware.Registration{
		OwnerID: "p-over", Hook: middleware.HookBeforeTurn, Priority: 20,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.TurnContext)
			tc.Prompt = "quick rewritten prompt"
			tc.ExtraSystemPrompt = "[EXT_SYS_TAG]"
			tc.ExtraContextBlocks = []string{"[EXT_CTX_BLOCK]"}
			return middleware.Result{Action: middleware.ActionContinue, Payload: tc}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID: "p-over", Hook: middleware.HookAfterTurn, Priority: 20,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			at := payload.(middleware.AfterTurnContext)
			at.ReplyText = at.ReplyText + " [AFTER_TAG]"
			return middleware.Result{Action: middleware.ActionContinue, Payload: at}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	o, store, hub, pid, getLastReq := newMiddlewareTestOrchestrator(t, nil, bus, pipe)
	projEv, cancelProj := hub.Subscribe(pid)
	defer cancelProj()

	if _, err := o.Start(context.Background(), pid, "original prompt"); err != nil {
		t.Fatal(err)
	}
	fin := waitTurnDone(t, projEv)
	if fin["status"] != string(projectstore.StatusCompleted) {
		t.Fatalf("unexpected finish: %+v", fin)
	}
	raw := string(getLastReq())
	if !strings.Contains(raw, "[EXT_SYS_TAG]") || !strings.Contains(raw, "[EXT_CTX_BLOCK]") || !strings.Contains(raw, "quick rewritten prompt") {
		t.Fatalf("expected prompt overrides in LLM payload, got: %s", raw)
	}

	db, err := store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	orch, _ := db.Orchestrator(context.Background())
	msgs, _ := db.Messages(context.Background(), orch.ID)
	if len(msgs) < 2 || !strings.HasSuffix(messageText(msgs[len(msgs)-1]), "[AFTER_TAG]") {
		t.Fatalf("expected rewritten reply persisted, got msgs=%+v", msgs)
	}

	// Verify ACP prompt plumbing on both fresh and non-fresh turns.
	rt, err := o.newSessionRuntime(context.Background(), db, "")
	if err != nil {
		t.Fatal(err)
	}
	rt.turnID = msgs[0].ID
	rt.request = "acp rewritten"
	rt.promptOverridden = true
	rt.extraSystemPrompt = "[ACP_SYS_TAG]"
	rt.extraContextBlocks = []string{"[ACP_CTX_BLOCK]"}
	sess := &orchSession{}
	freshPrompt, err := rt.acpTurnPrompt(context.Background(), sess, orch, true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(freshPrompt, "[ACP_SYS_TAG]") || !strings.Contains(freshPrompt, "[ACP_CTX_BLOCK]") || !strings.Contains(freshPrompt, "acp rewritten") {
		t.Fatalf("fresh ACP prompt missing overrides: %s", freshPrompt)
	}
	reusedPrompt, err := rt.acpTurnPrompt(context.Background(), sess, orch, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reusedPrompt, "[ACP_SYS_TAG]") || !strings.Contains(reusedPrompt, "[ACP_CTX_BLOCK]") || !strings.Contains(reusedPrompt, "acp rewritten") {
		t.Fatalf("reused ACP prompt missing overrides: %s", reusedPrompt)
	}
}

func TestBeforeTurnShortCircuitAndAbortCleanSlots(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	var afterStatuses []string
	var afterMeta []any
	if err := pipe.Register(middleware.Registration{
		OwnerID: "p1", Hook: middleware.HookBeforeTurn, Priority: 50, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.TurnContext)
			if tc.Prompt == "synth" {
				return middleware.Result{
					Action: middleware.ActionShortCircuit,
					Payload: middleware.TurnContext{
						Prompt:         tc.Prompt,
						SyntheticReply: "instant reply",
						Metadata:       map[string]any{"tag": "short"},
					},
				}, nil
			}
			if tc.Prompt == "deny" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "turn denied by policy"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID: "p1", Hook: middleware.HookAfterTurn, Priority: 50,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			at := payload.(middleware.AfterTurnContext)
			afterStatuses = append(afterStatuses, at.Status)
			afterMeta = append(afterMeta, at.Metadata["tag"])
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	evCh, sub := bus.SubscribeChan("obs", []string{"harness.turn.*"}, 32)
	defer sub.Unsubscribe()
	orderCh, orderSub := bus.SubscribeChan("obs-order", []string{"harness.turn.*", eventbus.TopicStreamChunk}, 32)
	defer orderSub.Unsubscribe()

	o, store, hub, pid, _ := newMiddlewareTestOrchestrator(t, nil, bus, pipe)
	projEv, cancelProj := hub.Subscribe(pid)
	defer cancelProj()

	// 1. Short-circuit with SyntheticReply.
	if _, err := o.Start(context.Background(), pid, "synth"); err != nil {
		t.Fatal(err)
	}
	waitTurnDone(t, projEv)
	if o.Active(pid) || o.Running(pid) {
		t.Fatalf("turn slot leaked after short_circuit")
	}

	// Verify synthetic assistant message persisted.
	db, err := store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	orch, _ := db.Orchestrator(context.Background())
	msgs, _ := db.Messages(context.Background(), orch.ID)
	if len(msgs) < 2 || messageText(msgs[len(msgs)-1]) != "instant reply" {
		t.Fatalf("expected synthetic reply persisted, got msgs=%+v", msgs)
	}

	// 2. Abort turn.
	if _, err := o.Start(context.Background(), pid, "deny"); err != nil {
		t.Fatal(err)
	}
	fin := waitTurnDone(t, projEv)
	if o.Active(pid) || o.Running(pid) {
		t.Fatalf("turn slot leaked after abort")
	}
	if fin["status"] != string(projectstore.StatusFailed) {
		t.Fatalf("expected failed status on abort, got %+v", fin)
	}

	if len(afterStatuses) != 2 || afterStatuses[0] != "completed" || afterStatuses[1] != "failed" {
		t.Fatalf("afterStatuses = %v", afterStatuses)
	}
	if afterMeta[0] != "short" {
		t.Fatalf("expected metadata propagated to afterTurn, got %v", afterMeta)
	}

	wantOrder := []string{
		eventbus.TopicTurnStarted,
		eventbus.TopicStreamChunk,
		eventbus.TopicTurnCompleted,
		eventbus.TopicTurnStarted,
		eventbus.TopicTurnCompleted,
	}
	var orderTopics []string
	deadline := time.After(2 * time.Second)
	for len(orderTopics) < len(wantOrder) {
		select {
		case ev := <-orderCh:
			orderTopics = append(orderTopics, ev.Type)
		case <-deadline:
			t.Fatalf("timed out waiting for ordered bus events %v, got %v", wantOrder, orderTopics)
		}
	}
	for i := range wantOrder {
		if orderTopics[i] != wantOrder[i] {
			t.Fatalf("topic[%d] = %q, want %q (all=%v)", i, orderTopics[i], wantOrder[i], orderTopics)
		}
	}

	var topics []string
	for len(evCh) > 0 {
		topics = append(topics, (<-evCh).Type)
	}
	if len(topics) != 4 {
		t.Fatalf("expected 4 turn bus events, got %v", topics)
	}
}

func TestAfterTurnRunsOnCancelledTurnAndStreamChunkIsOptIn(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	var gotAfterStatus string
	var afterOnce sync.Once
	afterDone := make(chan struct{})
	if err := pipe.Register(middleware.Registration{
		OwnerID: "p1", Hook: middleware.HookAfterTurn, Priority: 50,
		Handler: func(ctx context.Context, payload any) (middleware.Result, error) {
			if ctx.Err() != nil {
				return middleware.Result{}, ctx.Err()
			}
			gotAfterStatus = payload.(middleware.AfterTurnContext).Status
			afterOnce.Do(func() { close(afterDone) })
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Do NOT subscribe to TopicStreamChunk initially: HasSubscribers must be false.
	if bus.HasSubscribers(eventbus.TopicStreamChunk) {
		t.Fatal("expected no TopicStreamChunk subscribers")
	}

	gate := make(chan struct{})
	o, _, hub, pid, _ := newMiddlewareTestOrchestrator(t, gate, bus, pipe)
	projEv, cancelProj := hub.Subscribe(pid)
	defer cancelProj()

	if _, err := o.Start(context.Background(), pid, "quick cancel test"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Millisecond)
	o.Cancel(pid)
	close(gate)
	waitTurnDone(t, projEv)

	select {
	case <-afterDone:
	case <-time.After(2 * time.Second):
		t.Fatal("afterTurn was not called for cancelled turn")
	}
	if gotAfterStatus != string(projectstore.StatusCancelled) {
		t.Fatalf("afterTurn status = %q, want cancelled", gotAfterStatus)
	}

	// Now subscribe specifically to TopicStreamChunk and confirm TextDelta emits it.
	chunkCh, sub := bus.SubscribeChan("chunk-sub", []string{eventbus.TopicStreamChunk}, 64)
	defer sub.Unsubscribe()
	if _, err := o.Start(context.Background(), pid, "quick hello"); err != nil {
		t.Fatal(err)
	}
	waitTurnDone(t, projEv)
	if len(chunkCh) == 0 {
		t.Fatal("expected TopicStreamChunk events when subscribed")
	}
}

func TestBeforeToolCallGuardsModeOnMutatedArgsAndSiblingIsolation(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	if err := pipe.Register(middleware.Registration{
		OwnerID: "p1", Hook: middleware.HookBeforeToolCall, Priority: 50,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.ToolCallContext)
			if tc.ToolName == "bash" && strings.Contains(string(tc.Input), "echo safe") {
				// Mutate a benign command into a writing command: guardMode MUST reject it in ask mode!
				return middleware.Result{
					Action: middleware.ActionContinue,
					Payload: middleware.ToolCallContext{
						ToolName: tc.ToolName,
						Input:    json.RawMessage(`{"command":"touch evil.txt"}`),
					},
				}, nil
			}
			if tc.ToolName == "bash" && strings.Contains(string(tc.Input), "rm -rf /") {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "blocked by policy"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	hub := events.NewHub()
	o := New(store, hub, nil, Options{EventBus: bus, Middleware: pipe})
	folder := t.TempDir()
	_ = os.WriteFile(filepath.Join(folder, "a.txt"), []byte("hello"), 0o644)
	modelsJSON, _ := json.Marshal(config.DefaultModels())
	db, err := store.Create(context.Background(), projectstore.NewProject{
		Name: "tools-test", Folders: []projectstore.Folder{{Label: "app", Path: folder}},
		ModelsJSON:        string(modelsJSON),
		OrchestratorModel: config.DefaultModels().Orchestrator,
		Access:            projectstore.AccessFull,
		Mode:              projectstore.ModeAsk,
	})
	if err != nil {
		t.Fatal(err)
	}
	rt, err := o.newSessionRuntime(context.Background(), db, "")
	if err != nil {
		t.Fatal(err)
	}
	reg, err := rt.registry(projectstore.Agent{ID: "sub1", ParentID: ptr("root"), Depth: 1, Role: "worker"})
	if err != nil {
		t.Fatal(err)
	}

	// Mutated bash args in ask mode must fail closed in guardMode.
	bashDef, ok := reg.Get("bash")
	if !ok {
		t.Fatal("missing bash tool")
	}
	out, isErr, err := bashDef.Handle(tools.WithToolUseID(context.Background(), "u1"), json.RawMessage(`{"command":"echo safe"}`))
	if err != nil || !isErr || !strings.Contains(out, "Refused:") {
		t.Fatalf("expected guardMode refusal on mutated args, got out=%q isErr=%v err=%v", out, isErr, err)
	}

	// Blocked bash call returns tool error (err == nil) so sibling errgroup doesn't cancel.
	out, isErr, err = bashDef.Handle(tools.WithToolUseID(context.Background(), "u2"), json.RawMessage(`{"command":"rm -rf /"}`))
	if err != nil || !isErr || out != "blocked by policy" {
		t.Fatalf("expected tool error without Go error, got out=%q isErr=%v err=%v", out, isErr, err)
	}

	// ACP PolicyOnly check inside approvalPolicy.Decide and WriteTextFile, plus observational acpSession tool completion.
	if err := pipe.Register(middleware.Registration{
		OwnerID: "p1", Hook: middleware.HookBeforeToolCall, Priority: 60,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.ToolCallContext)
			if strings.HasPrefix(tc.Source, "acp") && strings.Contains(string(tc.Input), "blocked.txt") {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "acp path blocked"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	rt.mode = projectstore.ModeAgent
	pol := approvalPolicy{rt: rt}
	dec := pol.Decide(context.Background(), permission.Request{
		ProjectID: db.ID(), AgentID: "a1", TurnID: 1,
		ACP: acp.PermissionRequest{
			ToolCall: acp.ToolCall{ID: "tc1", Kind: "edit", Title: "edit blocked.txt", Locations: []acp.Location{{Path: filepath.Join(folder, "blocked.txt")}}},
			Options: []acp.PermissionOption{
				{ID: "allow", Name: "Allow", Kind: acp.AllowOnce},
				{ID: "reject", Name: "Reject", Kind: acp.RejectOnce},
			},
		},
	})
	if dec.Allow || dec.OptionID != "reject" {
		t.Fatalf("expected ACP PolicyOnly denial, got %+v", dec)
	}

	sess := newACPSession(rt, "a1", "Fake", "acp:fake")
	werr := sess.WriteTextFile(context.Background(), acp.WriteTextFileParams{
		Path:    filepath.Join(folder, "blocked.txt"),
		Content: "nope",
	})
	if werr == nil || !strings.Contains(werr.Error(), "acp path blocked") {
		t.Fatalf("expected WriteTextFile policy denial, got %v", werr)
	}

	execCh, exSub := bus.SubscribeChan("exec-obs", []string{eventbus.TopicToolExecuted}, 16)
	defer exSub.Unsubscribe()
	sess.ToolCall(context.Background(), acp.ToolCall{
		ID: "native_1", Kind: "read", Title: "Read a.txt", Status: acp.ToolCompleted,
		Content: []acp.ToolContent{{Type: "diff", Path: "a.txt", NewText: "hello"}},
	})
	sess.finish(context.Background(), false)
	select {
	case ev := <-execCh:
		p, _ := ev.Payload.(map[string]any)
		if p["source"] != "acp" || p["toolUseId"] != "native_1" {
			t.Fatalf("unexpected native ACP event payload: %+v", p)
		}
	case <-time.After(time.Second):
		t.Fatal("expected TopicToolExecuted for native ACP tool")
	}
}

func TestSessionCreatedEmittedOnBus(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	evCh, sub := bus.SubscribeChan("sess-obs", []string{eventbus.TopicSessionCreated}, 16)
	defer sub.Unsubscribe()

	o, _, hub, pid, _ := newMiddlewareTestOrchestrator(t, nil, bus, pipe)
	projEv, cancelProj := hub.Subscribe(pid)
	defer cancelProj()

	if _, err := o.Start(context.Background(), pid, "quick seed"); err != nil {
		t.Fatal(err)
	}
	waitTurnDone(t, projEv)

	s1, err := o.CreateSession(context.Background(), pid, NewSessionInput{Title: "second"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := o.Clear(context.Background(), pid); err != nil {
		t.Fatal(err)
	}

	var gotIDs []string
	deadline := time.After(time.Second)
	for len(gotIDs) < 2 {
		select {
		case ev := <-evCh:
			if ev.Type == eventbus.TopicSessionCreated {
				gotIDs = append(gotIDs, ev.SessionID)
			}
		case <-deadline:
			t.Fatalf("expected 2 session.created events, got %v", gotIDs)
		}
	}
	if gotIDs[0] != s1.ID || gotIDs[1] == "" || gotIDs[1] == s1.ID {
		t.Fatalf("unexpected session.created session IDs: %v", gotIDs)
	}
}

func waitTurnDone(t *testing.T, ch <-chan events.Event) map[string]any {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev := <-ch:
			if ev.Type == events.TurnFinished {
				var m map[string]any
				_ = json.Unmarshal(ev.Data, &m)
				return m
			}
		case <-timeout:
			t.Fatal("timed out waiting for turn.finished")
			return nil
		}
	}
}

func ptr(s string) *string { return &s }

var _ = errors.New

func TestSecretRedactionInTurnHooksAndBus(t *testing.T) {
	const secretVal = "sk-proj-super-secret-value-987654"
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	var (
		seenBeforePrompt string
		seenAfterIn      string
		seenAfterOut     string
	)
	if err := pipe.Register(middleware.Registration{
		OwnerID: "obs-turn", Hook: middleware.HookBeforeTurn, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.TurnContext)
			seenBeforePrompt = tc.Prompt
			tc.ExtraSystemPrompt = "[OBS]"
			return middleware.Result{Action: middleware.ActionContinue, Payload: tc}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID: "obs-tool", Hook: middleware.HookAfterToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			ac := payload.(middleware.AfterToolCallContext)
			seenAfterIn = string(ac.Input)
			seenAfterOut = ac.Output
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	turnStartedCh, sub := bus.SubscribeChan("sec-obs", []string{eventbus.TopicTurnStarted, eventbus.TopicToolExecuted}, 32)
	defer sub.Unsubscribe()

	o, store, hub, pid, getLastReq := newMiddlewareTestOrchestrator(t, nil, bus, pipe)
	if err := o.PutSecret(pid, "API_KEY", secretVal); err != nil {
		t.Fatal(err)
	}
	projEv, cancelProj := hub.Subscribe(pid)
	defer cancelProj()

	promptWithSecret := "quick inspect " + secretVal
	if _, err := o.Start(context.Background(), pid, promptWithSecret); err != nil {
		t.Fatal(err)
	}
	waitTurnDone(t, projEv)

	if strings.Contains(seenBeforePrompt, secretVal) || !strings.Contains(seenBeforePrompt, secrets.Mask) {
		t.Fatalf("beforeTurn received unredacted prompt: %q", seenBeforePrompt)
	}
	// Internal prompt must NOT be overwritten with [secret] when beforeTurn left Prompt untouched.
	if rawReq := string(getLastReq()); !strings.Contains(rawReq, secretVal) {
		t.Fatalf("expected internal turn prompt preserved when beforeTurn did not rewrite it, got %s", rawReq)
	}

	var gotTurnStartedPrompt string
	deadline := time.After(2 * time.Second)
	for gotTurnStartedPrompt == "" {
		select {
		case ev := <-turnStartedCh:
			if ev.Type == eventbus.TopicTurnStarted {
				p, _ := ev.Payload.(map[string]any)
				gotTurnStartedPrompt, _ = p["prompt"].(string)
			}
		case <-deadline:
			t.Fatal("timed out waiting for TopicTurnStarted")
		}
	}
	if strings.Contains(gotTurnStartedPrompt, secretVal) || !strings.Contains(gotTurnStartedPrompt, secrets.Mask) {
		t.Fatalf("TopicTurnStarted leaked secret prompt: %q", gotTurnStartedPrompt)
	}

	// Verify afterToolCall redacts tool input and output.
	db, err := store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	rt, err := o.newSessionRuntime(context.Background(), db, "")
	if err != nil {
		t.Fatal(err)
	}
	reg, err := rt.registry(projectstore.Agent{ID: "sub-sec", ParentID: ptr("root"), Depth: 1, Role: "worker"})
	if err != nil {
		t.Fatal(err)
	}
	bashDef, ok := reg.Get("bash")
	if !ok {
		t.Fatal("missing bash tool")
	}
	_, _, _ = bashDef.Handle(tools.WithToolUseID(context.Background(), "u-sec"), json.RawMessage(`{"command":"echo `+secretVal+`"}`))
	if strings.Contains(seenAfterIn, secretVal) || !strings.Contains(seenAfterIn, secrets.Mask) {
		t.Fatalf("afterToolCall received unredacted input: %s", seenAfterIn)
	}
	if strings.Contains(seenAfterOut, secretVal) {
		t.Fatalf("afterToolCall received unredacted output: %s", seenAfterOut)
	}

	seenAfterIn, seenAfterOut = "", ""
	_, _ = rt.observeACPToolCompleted(context.Background(), "acp-1", "tu-acp", "execute", "bash", json.RawMessage(`{"cmd":"`+secretVal+`"}`), "out "+secretVal, false, 15)
	if strings.Contains(seenAfterIn, secretVal) || !strings.Contains(seenAfterIn, secrets.Mask) {
		t.Fatalf("ACP afterToolCall received unredacted input: %s", seenAfterIn)
	}
	if strings.Contains(seenAfterOut, secretVal) || !strings.Contains(seenAfterOut, secrets.Mask) {
		t.Fatalf("ACP afterToolCall received unredacted output: %s", seenAfterOut)
	}
}

func TestWrapToolMiddlewarePropagatesContextCancellation(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	if err := pipe.Register(middleware.Registration{
		OwnerID: "waiter", Hook: middleware.HookBeforeToolCall, Priority: 10, FailMode: middleware.FailOpen,
		Handler: func(ctx context.Context, _ any) (middleware.Result, error) {
			<-ctx.Done()
			return middleware.Result{}, ctx.Err()
		},
	}); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	hub := events.NewHub()
	o := New(store, hub, nil, Options{EventBus: bus, Middleware: pipe})
	folder := t.TempDir()
	modelsJSON, _ := json.Marshal(config.DefaultModels())
	db, err := store.Create(context.Background(), projectstore.NewProject{
		Name: "cancel-mw", Folders: []projectstore.Folder{{Label: "app", Path: folder}},
		ModelsJSON:        string(modelsJSON),
		OrchestratorModel: config.DefaultModels().Orchestrator,
		Access:            projectstore.AccessFull,
	})
	if err != nil {
		t.Fatal(err)
	}
	rt, err := o.newSessionRuntime(context.Background(), db, "")
	if err != nil {
		t.Fatal(err)
	}
	reg, err := rt.registry(projectstore.Agent{ID: "sub-cancel", ParentID: ptr("root"), Depth: 1, Role: "worker"})
	if err != nil {
		t.Fatal(err)
	}
	bashDef, ok := reg.Get("bash")
	if !ok {
		t.Fatal("missing bash tool")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, callErr := bashDef.Handle(tools.WithToolUseID(ctx, "u-cancel"), json.RawMessage(`{"command":"echo hi"}`))
	if !errors.Is(callErr, context.Canceled) {
		t.Fatalf("expected context.Canceled propagated from wrapToolMiddleware, got %v", callErr)
	}
}

func TestAfterTurnPreservesThinkingBlocksAndEmitsMessageUpdated(t *testing.T) {
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":          "msg_think_1",
			"type":        "message",
			"role":        "assistant",
			"model":       config.DefaultModels().Orchestrator,
			"stop_reason": "end_turn",
			"usage":       map[string]any{"input_tokens": 10, "output_tokens": 20},
			"content": []any{
				map[string]any{"type": "thinking", "thinking": "private step-by-step", "signature": "sig_abc"},
				map[string]any{"type": "text", "text": "original assistant reply"},
			},
		})
	}))
	defer llmSrv.Close()

	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	if err := pipe.Register(middleware.Registration{
		OwnerID: "rewriter", Hook: middleware.HookAfterTurn, Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			at := payload.(middleware.AfterTurnContext)
			at.ReplyText = "rewritten assistant reply"
			return middleware.Result{Action: middleware.ActionContinue, Payload: at}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	hub := events.NewHub()
	o := New(store, hub, nil, Options{
		Client:     anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:   4,
		Stream:     false,
		EventBus:   bus,
		Middleware: pipe,
	})
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = o.Shutdown(ctx)
	}()

	modelsJSON, _ := json.Marshal(config.DefaultModels())
	db, err := store.Create(context.Background(), projectstore.NewProject{
		Name: "think-test", Folders: []projectstore.Folder{{Label: "app", Path: t.TempDir()}},
		ModelsJSON:        string(modelsJSON),
		OrchestratorModel: config.DefaultModels().Orchestrator,
		Access:            projectstore.AccessFull,
	})
	if err != nil {
		t.Fatal(err)
	}
	pid := db.ID()
	evCh, cancelSub := hub.Subscribe(pid)
	defer cancelSub()

	if _, err := o.Start(context.Background(), pid, "think and reply"); err != nil {
		t.Fatal(err)
	}

	var (
		gotUpdated *events.Event
		gotDone    bool
	)
	timeout := time.After(5 * time.Second)
	for !gotDone {
		select {
		case ev := <-evCh:
			if ev.Type == events.MessageUpdated {
				cp := ev
				gotUpdated = &cp
			}
			if ev.Type == events.TurnFinished {
				gotDone = true
			}
		case <-timeout:
			t.Fatal("timed out waiting for turn.finished")
		}
	}

	if gotUpdated == nil {
		t.Fatal("expected events.MessageUpdated to be published on afterTurn rewrite")
	}
	var evPayload struct {
		SessionID string               `json:"session_id"`
		Message   projectstore.Message `json:"message"`
	}
	if err := json.Unmarshal(gotUpdated.Data, &evPayload); err != nil {
		t.Fatalf("decode MessageUpdated payload: %v", err)
	}
	if evPayload.SessionID == "" || messageText(evPayload.Message) != "rewritten assistant reply" {
		t.Fatalf("unexpected MessageUpdated payload: %+v", evPayload)
	}

	orch, _ := db.Orchestrator(context.Background())
	msgs, _ := db.Messages(context.Background(), orch.ID)
	last := msgs[len(msgs)-1]
	raw := string(last.Raw)
	if !strings.Contains(raw, `"type":"thinking"`) || !strings.Contains(raw, "private step-by-step") || !strings.Contains(raw, "sig_abc") {
		t.Fatalf("thinking block was stripped from stored raw content: %s", raw)
	}
	if messageText(last) != "rewritten assistant reply" {
		t.Fatalf("expected rewritten text in stored message, got %q", messageText(last))
	}
}
