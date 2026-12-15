package orchestrator_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestOpenCodeDispatchAutoAnthropicOpenAIAndErrors(t *testing.T) {
	type callRec struct {
		path, auth, xkey, model string
	}
	var mu sync.Mutex
	var calls []callRec
	var fail401 bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		model, _ := body["model"].(string)

		mu.Lock()
		calls = append(calls, callRec{
			path:  r.URL.Path,
			auth:  r.Header.Get("Authorization"),
			xkey:  r.Header.Get("X-Api-Key"),
			model: model,
		})
		is401 := fail401
		mu.Unlock()

		w.Header().Set("x-ratelimit-remaining-requests", "77")
		if is401 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"bad key","code":"invalid_api_key"}}`))
			return
		}

		stream, _ := body["stream"].(bool)
		switch r.URL.Path {
		case "/v1/messages":
			if !stream {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"m1","type":"message","role":"assistant","model":"` + model + `","stop_reason":"end_turn","content":[{"type":"text","text":"ant-ok"}],"usage":{"input_tokens":5,"output_tokens":2}}`))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: message_start\ndata: %s\n\n", `{"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"`+model+`","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}`)
			fmt.Fprintf(w, "event: content_block_start\ndata: %s\n\n", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
			fmt.Fprintf(w, "event: content_block_delta\ndata: %s\n\n", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ant-ok"}}`)
			fmt.Fprintf(w, "event: content_block_stop\ndata: %s\n\n", `{"type":"content_block_stop","index":0}`)
			fmt.Fprintf(w, "event: message_delta\ndata: %s\n\n", `{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}`)
			fmt.Fprintf(w, "event: message_stop\ndata: %s\n\n", `{"type":"message_stop"}`)
		case "/responses":
			if !stream {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"r1","model":"` + model + `","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"resp-ok"}]}],"usage":{"input_tokens":6,"output_tokens":3}}`))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: response.reasoning_summary_text.delta\ndata: %s\n\n", `{"type":"response.reasoning_summary_text.delta","delta":"ponder "}`)
			fmt.Fprintf(w, "event: response.output_text.delta\ndata: %s\n\n", `{"type":"response.output_text.delta","delta":"resp-ok"}`)
			fmt.Fprintf(w, "event: response.completed\ndata: %s\n\n", `{"type":"response.completed","response":{"id":"r1","model":"`+model+`","status":"completed","usage":{"input_tokens":6,"output_tokens":3}}}`)
		case "/chat/completions":
			if !stream {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"c1","model":"` + model + `","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"chat-ok"}}],"usage":{"prompt_tokens":7,"completion_tokens":2}}`))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: %s\n\n", `{"id":"c1","model":"`+model+`","choices":[{"delta":{"content":"chat-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}`)
			fmt.Fprint(w, "data: [DONE]\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	var obsModels []string
	var obsMu sync.Mutex
	r := newRigWith(t, &upstreamCounter{}, orchestrator.Options{
		Stream:             true,
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
		OpenCodeAPIKey:     "oc-key-1",
		OpenCodeBaseURL:    srv.URL,
		OpenCodeSDK:        config.OpenCodeSDKAuto,
		ResponseObserver: func(_, model string, h http.Header) {
			obsMu.Lock()
			defer obsMu.Unlock()
			obsModels = append(obsModels, model+":"+h.Get("x-ratelimit-remaining-requests"))
		},
	})

	runModel := func(fullModel, wantText, wantPath, wantAuth, wantXKey, wantWireModel string) {
		t.Helper()
		name := fullModel
		folders := []project.FolderInput{{Path: t.TempDir()}}
		pid, err := r.svc.Create(context.Background(), project.Input{
			Name:    &name,
			Folders: &folders,
			Models: &config.Models{
				Orchestrator: fullModel,
				Fast:         fullModel,
				Balanced:     fullModel,
				Deep:         fullModel,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if st := r.run(t, pid.ID, "hello", nil); st != "completed" {
			orch := r.agents(t, pid.ID)[0]
			t.Fatalf("%s status=%s err=%v", fullModel, st, orch.Error)
		}
		mu.Lock()
		got := calls[len(calls)-1]
		mu.Unlock()
		if got.path != wantPath || got.auth != wantAuth || got.xkey != wantXKey || got.model != wantWireModel {
			t.Fatalf("%s wire call = %+v, want path=%q auth=%q xkey=%q model=%q", fullModel, got, wantPath, wantAuth, wantXKey, wantWireModel)
		}
		orch := r.agents(t, pid.ID)[0]
		if orch.Result == nil || *orch.Result != wantText {
			t.Fatalf("%s result = %v, want %q", fullModel, orch.Result, wantText)
		}
	}

	// 1. auto: Claude -> Anthropic /messages (x-api-key)
	runModel("opencode:claude-sonnet-4-5", "ant-ok", "/v1/messages", "", "oc-key-1", "claude-sonnet-4-5")
	// 2. auto: GPT/Codex -> OpenAI /responses (Bearer)
	runModel("opencode:gpt-5.2-codex", "resp-ok", "/responses", "Bearer oc-key-1", "", "gpt-5.2-codex")
	// 3. auto: Other -> OpenAI /chat/completions (Bearer)
	runModel("opencode:qwen3-coder", "chat-ok", "/chat/completions", "Bearer oc-key-1", "", "qwen3-coder")

	// 4. OPENCODE_SDK=openai forces Claude via /chat/completions (Bearer)
	r.orch.SetOpenCode("oc-key-2", srv.URL, config.OpenCodeSDKOpenAI)
	runModel("opencode:claude-sonnet-4-5", "chat-ok", "/chat/completions", "Bearer oc-key-2", "", "claude-sonnet-4-5")

	// 5. OPENCODE_SDK=anthropic forces non-Claude via /v1/messages (x-api-key)
	r.orch.SetOpenCode("oc-key-3", srv.URL, config.OpenCodeSDKAnthropic)
	runModel("opencode:qwen3-coder", "ant-ok", "/v1/messages", "", "oc-key-3", "qwen3-coder")

	// 6. ResponseObserver observed wire model + headers without opencode: prefix.
	obsMu.Lock()
	gotObs := slices.Clone(obsModels)
	obsMu.Unlock()
	if !slices.Contains(gotObs, "gpt-5.2-codex:77") || !slices.Contains(gotObs, "qwen3-coder:77") {
		t.Fatalf("observer calls = %v", gotObs)
	}

	// 7. 401 from OpenAI maps to ApiKeyRejected.
	mu.Lock()
	fail401 = true
	mu.Unlock()
	r.orch.SetOpenCode("bad-key", srv.URL, config.OpenCodeSDKOpenAI)
	name401 := "fail401"
	folders401 := []project.FolderInput{{Path: t.TempDir()}}
	p401, err := r.svc.Create(context.Background(), project.Input{
		Name:    &name401,
		Folders: &folders401,
		Models:  &config.Models{Orchestrator: "opencode:qwen3-coder", Fast: "opencode:qwen3-coder", Balanced: "opencode:qwen3-coder", Deep: "opencode:qwen3-coder"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if st := r.run(t, p401.ID, "hi", nil); st != string(projectstore.StatusFailed) {
		t.Fatalf("401 turn status = %s, want failed", st)
	}
	orch401 := r.agents(t, p401.ID)[0]
	if orch401.Error == nil || !strings.Contains(strings.ToLower(*orch401.Error), "key") {
		t.Fatalf("401 error = %v", orch401.Error)
	}

	// 8. Empty OPENCODE_API_KEY fails before making any upstream request.
	before := len(calls)
	r.orch.SetOpenCode("", srv.URL, config.OpenCodeSDKAuto)
	if st := r.run(t, p401.ID, "hi again", nil); st != string(projectstore.StatusFailed) {
		t.Fatalf("no-key status = %s", st)
	}
	if len(calls) != before {
		t.Fatalf("request made without OPENCODE_API_KEY: %d -> %d", before, len(calls))
	}
}
