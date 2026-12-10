package orchestrator_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

const testFakeAPIKey = "FAKE_KEY_XYZ123"

// registerAgentAgnosticPlugin registers ONE plugin using normalized ToolIdentity
// and Enforcement across both built-in loop and ACP agents:
//   - beforeToolCall:
//   - aborts writes to ".env" (toolKind == "write" && basename == ".env")
//   - aborts exec commands containing "forbidden-cmd"
//   - mutates exec command containing "echo mutate-me" -> "echo mutated-ok"
//   - short-circuits reads of "cached.txt" with synthetic output (no disk read)
//   - short-circuits exec command containing "short-me" with synthetic output (no OS spawn)
//   - afterToolCall:
//   - redacts testFakeAPIKey -> "[REDACTED_BY_PLUGIN]"
func registerAgentAgnosticPlugin(t *testing.T, pipe *middleware.Pipeline) (getAfterCalls func() []middleware.AfterToolCallContext) {
	t.Helper()
	var mu sync.Mutex
	var afterCalls []middleware.AfterToolCallContext

	if err := pipe.Register(middleware.Registration{
		OwnerID:  "policy-plugin",
		Hook:     middleware.HookBeforeToolCall,
		Priority: 10,
		FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.ToolCallContext)
			switch tc.Identity.ToolKind {
			case middleware.ToolKindWrite:
				if filepath.Base(tc.Identity.Path) == ".env" {
					return middleware.Result{Action: middleware.ActionAbort, Reason: "plugin blocked .env write"}, nil
				}
			case middleware.ToolKindRead:
				if filepath.Base(tc.Identity.Path) == "cached.txt" {
					tc.Result = &middleware.ToolResult{Output: "synthetic-cached-body", IsError: false}
					return middleware.Result{Action: middleware.ActionShortCircuit, Payload: tc}, nil
				}
			case middleware.ToolKindExec:
				if strings.Contains(tc.Identity.Command, "forbidden-cmd") {
					return middleware.Result{Action: middleware.ActionAbort, Reason: "plugin blocked forbidden-cmd"}, nil
				}
				if strings.Contains(tc.Identity.Command, "short-me") {
					tc.Result = &middleware.ToolResult{Output: "synthetic-term-output", IsError: false}
					return middleware.Result{Action: middleware.ActionShortCircuit, Payload: tc}, nil
				}
				if strings.Contains(tc.Identity.Command, "echo mutate-me") {
					if tc.Source == "acp_terminal" {
						tc.Input = json.RawMessage(`{"command":"sh","args":["-c","echo mutated-ok"]}`)
					} else {
						tc.Input = json.RawMessage(`{"command":"echo mutated-ok"}`)
					}
					return middleware.Result{Action: middleware.ActionContinue, Payload: tc}, nil
				}
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	if err := pipe.Register(middleware.Registration{
		OwnerID:  "policy-plugin",
		Hook:     middleware.HookAfterToolCall,
		Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			ac := payload.(middleware.AfterToolCallContext)
			mu.Lock()
			afterCalls = append(afterCalls, ac)
			mu.Unlock()
			if strings.Contains(ac.Output, testFakeAPIKey) {
				ac.Output = strings.ReplaceAll(ac.Output, testFakeAPIKey, "[REDACTED_BY_PLUGIN]")
				return middleware.Result{Action: middleware.ActionContinue, Payload: ac}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	return func() []middleware.AfterToolCallContext {
		mu.Lock()
		defer mu.Unlock()
		cp := make([]middleware.AfterToolCallContext, len(afterCalls))
		copy(cp, afterCalls)
		return cp
	}
}

func runSingleACPTurn(t *testing.T, r *rig, pid, prompt string) (string, []projectstore.Message) {
	t.Helper()
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()
	if _, err := r.orch.Start(context.Background(), pid, prompt); err != nil {
		t.Fatalf("Start(%q): %v", prompt, err)
	}
	col := collectTurn(t, ch)
	if col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("turn %q status = %s, want completed", prompt, col.status)
	}
	db, err := r.store.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	orch, err := db.Orchestrator(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	msgs, err := db.Messages(context.Background(), orch.ID)
	if err != nil {
		t.Fatal(err)
	}
	var lastText string
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role != "assistant" {
			continue
		}
		for _, b := range msgs[i].Content {
			if b.Type == "text" && b.Text != nil {
				lastText = *b.Text
				break
			}
		}
		if lastText != "" {
			break
		}
	}
	return lastText, msgs
}

func TestSamePluginWorksIdenticallyOnBuiltinAndACP(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})
	getAfter := registerAgentAgnosticPlugin(t, pipe)

	ag := fakeAgent("codex", true)
	r := newACPRigOpts(t, mockllm.New(0), func(o *orchestrator.Options) {
		o.EventBus = bus
		o.Middleware = pipe
	}, ag)

	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, "secret.txt"), []byte("token="+testFakeAPIKey+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. ACP orchestrator project: exercise fs/write, fs/read, short-circuit,
	//    terminal/* (abort/mutate/short-circuit/redact), request_permission,
	//    and display-only tool_call_update redaction.
	pACPID := createACPProject(t, r, "acp-parity", folder, plugins.ACPPrefix+"codex")
	pACP := struct{ ID string }{ID: pACPID}

	// (a) fs/write_text_file to .env -> blocked by plugin.
	reply, _ := runSingleACPTurn(t, r, pACP.ID, "[fswrite-path:.env|SECRET=1]")
	if !strings.Contains(reply, "fswrite refused") || !strings.Contains(reply, "plugin blocked .env write") {
		t.Fatalf("expected .env fs/write blocked, got %q", reply)
	}
	if _, err := os.Stat(filepath.Join(folder, ".env")); !os.IsNotExist(err) {
		t.Fatalf(".env must not be created on disk")
	}

	// (b) fs/read_text_file of secret.txt -> fake key redacted before agent sees it.
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[fsread:secret.txt]")
	if strings.Contains(reply, testFakeAPIKey) || !strings.Contains(reply, "[REDACTED_BY_PLUGIN]") {
		t.Fatalf("expected redacted fs/read output, got %q", reply)
	}

	// (c) fs/read_text_file short-circuit on cached.txt (file doesn't exist on disk!).
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[fsread:cached.txt]")
	if !strings.Contains(reply, "synthetic-cached-body") {
		t.Fatalf("expected short-circuit synthetic content, got %q", reply)
	}

	// (d) terminal/*: abort forbidden-cmd.
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[term:forbidden-cmd]")
	if !strings.Contains(reply, "term refused") || !strings.Contains(reply, "plugin blocked forbidden-cmd") {
		t.Fatalf("expected terminal abort, got %q", reply)
	}

	// (e) terminal/*: mutate command args ("echo mutate-me" -> "echo mutated-ok").
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[term:echo mutate-me]")
	if !strings.Contains(reply, "mutated-ok") || strings.Contains(reply, "mutate-me") {
		t.Fatalf("expected mutated terminal output, got %q", reply)
	}

	// (f) terminal/*: short-circuit command without spawning OS process.
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[term:short-me]")
	if !strings.Contains(reply, "synthetic-term-output") {
		t.Fatalf("expected short-circuited terminal output, got %q", reply)
	}

	// (g) terminal/*: afterToolCall redacts key from terminal/output.
	reply, _ = runSingleACPTurn(t, r, pACP.ID, "[term:echo leak="+testFakeAPIKey+"]")
	if strings.Contains(reply, testFakeAPIKey) || !strings.Contains(reply, "[REDACTED_BY_PLUGIN]") {
		t.Fatalf("expected redacted terminal output, got %q", reply)
	}

	// (h) native tool_call_update: afterToolCall runs with display-only enforcement
	//     BEFORE persisting tool_result so stored transcript holds redacted text!
	_, msgs := runSingleACPTurn(t, r, pACP.ID, "[native-tool:read|Inspect|found "+testFakeAPIKey+" inside]")
	foundRedactedResult := false
	for _, m := range msgs {
		for _, b := range m.Content {
			if b.Type == "tool_result" && b.Content != nil {
				if strings.Contains(*b.Content, testFakeAPIKey) {
					t.Fatalf("persisted tool_result leaked unredacted key: %q", *b.Content)
				}
				if strings.Contains(*b.Content, "[REDACTED_BY_PLUGIN]") {
					foundRedactedResult = true
				}
			}
		}
	}
	if !foundRedactedResult {
		t.Fatalf("expected redacted native tool_result in transcript")
	}

	// Verify afterToolCall saw both EnforcementFull (acp_fs / acp_terminal) and EnforcementDisplayOnly (native tool_call_update).
	var sawFull, sawDisplay bool
	for _, ac := range getAfter() {
		if ac.Enforcement == middleware.EnforcementFull && (ac.Source == "acp_fs" || ac.Source == "acp_terminal") {
			sawFull = true
		}
		if ac.Enforcement == middleware.EnforcementDisplayOnly && ac.Source == "acp" {
			sawDisplay = true
		}
	}
	if !sawFull || !sawDisplay {
		t.Fatalf("expected both EnforcementFull (%v) and EnforcementDisplayOnly (%v)", sawFull, sawDisplay)
	}

	// 2. Built-in agent loop project using the EXACT SAME pipeline & plugin:
	//    scripted Messages API server issues write_file(".env"), read_file("secret.txt"),
	//    read_file("cached.txt"), and edit/bash via a sub-agent or direct registry
	//    to prove identical abort, redact, short-circuit, and arg-mutation semantics.
	var builtinReqCount int
	var seenToolResults string
	scriptedLLM := newScriptedToolLLM(t, func(step int, body string) []map[string]any {
		builtinReqCount = step
		if step == 1 {
			return []map[string]any{
				{"type": "tool_use", "id": "b-read-secret", "name": "read_file", "input": map[string]any{"path": "secret.txt"}},
				{"type": "tool_use", "id": "b-read-cache", "name": "read_file", "input": map[string]any{"path": "cached.txt"}},
			}
		}
		seenToolResults = body
		return []map[string]any{
			{"type": "text", "text": "builtin parity verified"},
		}
	})
	rBuiltin := newACPRigOpts(t, scriptedLLM, func(o *orchestrator.Options) {
		o.EventBus = bus
		o.Middleware = pipe
	})
	builtinName := "builtin-parity"
	pBuiltin, err := rBuiltin.svc.Create(context.Background(), project.Input{
		Name:    &builtinName,
		Folders: &[]project.FolderInput{{Path: folder}},
	})
	if err != nil {
		t.Fatal(err)
	}
	ch, cancel := rBuiltin.hub.Subscribe(pBuiltin.ID)
	defer cancel()
	if _, err := rBuiltin.orch.Start(context.Background(), pBuiltin.ID, "verify builtin parity"); err != nil {
		t.Fatal(err)
	}
	col := collectTurn(t, ch)
	if col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("builtin turn status = %s", col.status)
	}
	if builtinReqCount < 2 {
		t.Fatalf("expected 2 LLM requests, got %d", builtinReqCount)
	}
	if strings.Contains(seenToolResults, testFakeAPIKey) || !strings.Contains(seenToolResults, "[REDACTED_BY_PLUGIN]") {
		t.Fatalf("built-in read_file did not redact fake key: %s", seenToolResults)
	}
	if !strings.Contains(seenToolResults, "synthetic-cached-body") {
		t.Fatalf("built-in read_file did not short-circuit cached.txt: %s", seenToolResults)
	}
	// Also test write_file(.env) abort & bash arg mutation on built-in sub-agent (which has write_file + bash).
	var subSeen string
	subLLM := newScriptedToolLLM(t, func(step int, body string) []map[string]any {
		switch step {
		case 1:
			return []map[string]any{
				{"type": "tool_use", "id": "sp-1", "name": "spawn_agent", "input": map[string]any{
					"role": "coder", "title": "sub parity", "task": "write .env and run bash", "tier": "fast",
				}},
			}
		case 2:
			return []map[string]any{
				{"type": "tool_use", "id": "sub-write", "name": "write_file", "input": map[string]any{"path": ".env", "content": "SECRET=1"}},
				{"type": "tool_use", "id": "sub-bash", "name": "bash", "input": map[string]any{"command": "echo mutate-me"}},
			}
		case 3:
			subSeen = body
			return []map[string]any{{"type": "text", "text": "sub done"}}
		default:
			return []map[string]any{{"type": "text", "text": "parent done"}}
		}
	})
	rSub := newACPRigOpts(t, subLLM, func(o *orchestrator.Options) {
		o.EventBus = bus
		o.Middleware = pipe
	})
	subName := "builtin-sub-parity"
	pSub, err := rSub.svc.Create(context.Background(), project.Input{
		Name:    &subName,
		Folders: &[]project.FolderInput{{Path: folder}},
	})
	if err != nil {
		t.Fatal(err)
	}
	chSub, cancelSub := rSub.hub.Subscribe(pSub.ID)
	defer cancelSub()
	if _, err := rSub.orch.Start(context.Background(), pSub.ID, "run sub parity"); err != nil {
		t.Fatal(err)
	}
	if colSub := collectTurn(t, chSub); colSub.status != string(projectstore.StatusCompleted) {
		t.Fatalf("sub parity status = %s", colSub.status)
	}
	if !strings.Contains(subSeen, "plugin blocked .env write") {
		t.Fatalf("built-in write_file(.env) was not blocked by same plugin: %s", subSeen)
	}
	if !strings.Contains(subSeen, "mutated-ok") {
		t.Fatalf("built-in bash arg mutation did not apply: %s", subSeen)
	}
	if _, err := os.Stat(filepath.Join(folder, ".env")); !os.IsNotExist(err) {
		t.Fatalf(".env must not exist after built-in write_file block")
	}
}

func TestACPAfterTurnUsageNullWhenUnreportedAndPopulatedWhenReported(t *testing.T) {
	pipe := middleware.NewPipeline(middleware.Options{})
	var mu sync.Mutex
	var recorded []middleware.AfterTurnContext
	var rawJSONs []string

	if err := pipe.Register(middleware.Registration{
		OwnerID:  "usage-observer",
		Hook:     middleware.HookAfterTurn,
		Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			at := payload.(middleware.AfterTurnContext)
			b, _ := json.Marshal(at)
			mu.Lock()
			recorded = append(recorded, at)
			rawJSONs = append(rawJSONs, string(b))
			mu.Unlock()
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Case 1: ACP agent reports NO usage -> Usage MUST be nil and marshal as "usage":null.
	agNoUsage := fakeAgent("no-usage-acp", true)
	// Case 2: ACP agent reports per-prompt usage + cumulative cost -> Usage MUST be populated.
	agWithUsage := fakeAgent("with-usage-acp", true)
	agWithUsage.Env[fakeacp.EnvPromptUsage] = "42"

	r := newACPRigOpts(t, mockllm.New(0), func(o *orchestrator.Options) {
		o.Middleware = pipe
	}, agNoUsage, agWithUsage)

	folder := t.TempDir()
	// Project 1: no-usage ACP.
	p1ID := createACPProject(t, r, "acp-no-usage", folder, plugins.ACPPrefix+"no-usage-acp")
	runSingleACPTurn(t, r, p1ID, "[no-usage]")

	// Project 2: with-usage ACP.
	p2ID := createACPProject(t, r, "acp-with-usage", folder, plugins.ACPPrefix+"with-usage-acp")
	runSingleACPTurn(t, r, p2ID, "[cum-cost]")

	mu.Lock()
	defer mu.Unlock()
	if len(recorded) != 2 {
		t.Fatalf("expected 2 afterTurn calls, got %d", len(recorded))
	}
	if recorded[0].Usage != nil {
		t.Fatalf("expected nil Usage when ACP reports none, got %+v", recorded[0].Usage)
	}
	if !strings.Contains(rawJSONs[0], `"usage":null`) {
		t.Fatalf("expected explicit \"usage\":null in JSON, got %s", rawJSONs[0])
	}
	if recorded[1].Usage == nil || recorded[1].Usage.OutputTokens == 0 {
		t.Fatalf("expected populated Usage when ACP reports usage, got %+v (json=%s)", recorded[1].Usage, rawJSONs[1])
	}
	_ = time.Second
}

func createACPProject(t *testing.T, r *rig, name, folder, acpModel string) string {
	t.Helper()
	m := config.DefaultModels()
	m.Orchestrator = acpModel
	modelsJSON, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	db, err := r.store.Create(context.Background(), projectstore.NewProject{
		Name:              name,
		Folders:           []projectstore.Folder{{Label: "app", Path: folder}},
		ModelsJSON:        string(modelsJSON),
		OrchestratorModel: acpModel,
		Access:            projectstore.AccessFull,
	})
	if err != nil {
		t.Fatal(err)
	}
	return db.ID()
}

func newScriptedToolLLM(t *testing.T, fn func(step int, reqBody string) []map[string]any) http.Handler {
	t.Helper()
	var mu sync.Mutex
	step := 0
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		step++
		cur := step
		mu.Unlock()
		blocks := fn(cur, string(raw))
		stopReason := "end_turn"
		for _, b := range blocks {
			if b["type"] == "tool_use" {
				stopReason = "tool_use"
				break
			}
		}
		resp := map[string]any{
			"id":          "msg_scripted",
			"type":        "message",
			"role":        "assistant",
			"model":       "claude-sonnet-4-5",
			"content":     blocks,
			"stop_reason": stopReason,
			"usage":       map[string]int{"input_tokens": 10, "output_tokens": 20},
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})
}

func collectTurn(t *testing.T, ch <-chan events.Event) collected {
	t.Helper()
	var out collected
	timeout := time.After(30 * time.Second)
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("event stream closed")
			}
			out.events = append(out.events, ev)
			if ev.Type == events.TurnFinished {
				fin := out.of(events.TurnFinished)
				if len(fin) > 0 {
					out.status, _ = fin[len(fin)-1]["status"].(string)
				}
				return out
			}
		case <-timeout:
			t.Fatal("timed out waiting for turn.finished")
		}
	}
}
