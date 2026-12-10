package orchestrator_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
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
