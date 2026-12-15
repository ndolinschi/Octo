package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// The QA finding: Ollama read "Ready · 4 models" while nothing listened on its port. Its state follows a probe of the
// server; "Check again" (POST /recheck) probes now.
func TestServeOllamaStateFollowsItsServer(t *testing.T) {
	emptyEnv(t)
	t.Setenv("HARNESS_NO_BUILTIN_PLUGINS", "1")
	addr := freeAddr(t) // nothing listens here (yet)
	t.Setenv("HARNESS_OLLAMA_BASE_URL", "http://"+addr)
	base := startServe(t, t.TempDir(), "127.0.0.1")

	type ollama struct {
		ID, State, Reach string
		Problem          *struct{ Message, Command, Action string }
	}
	var list struct{ Providers []ollama }
	_, raw := request(t, "GET", base+"/v1/providers", nil)
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	var o ollama
	for _, p := range list.Providers {
		if p.ID == "ollama" {
			o = p
		}
	}
	if o.State != "not_running" || o.Reach != "not_running" || o.Problem == nil ||
		o.Problem.Message != "Ollama is not running." || o.Problem.Command != "ollama serve" || o.Problem.Action != "recheck_provider" {
		t.Fatalf("ollama with nothing listening = %+v %s", o, raw)
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("port taken meanwhile: %v", err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("Ollama is running")) })}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	status, raw := request(t, "POST", base+"/v1/providers/ollama/recheck", nil)
	var after ollama
	if err := json.Unmarshal(raw, &after); err != nil {
		t.Fatal(err)
	}
	if status != 200 || after.State != "ready" || after.Reach != "ok" || after.Problem != nil {
		t.Fatalf("recheck after start = %d %+v", status, after)
	}
}

// The whole serve stack with no agent installed and no key: nothing can run, a
// project cannot be created; a key written through the settings screen makes
// the built-in loop ready at once, with no restart.
func TestServeProvidersFollowTheAPIKeyLive(t *testing.T) {
	emptyEnv(t)
	t.Setenv("HARNESS_NO_BUILTIN_PLUGINS", "1")
	dir := t.TempDir()
	base := startServe(t, dir, "127.0.0.1")
	work := t.TempDir()

	type resp struct {
		Connected int
		Suggested struct{ Orchestrator, Fast, Balanced, Deep string }
		Providers []struct{ ID, State string }
	}
	get := func() resp {
		status, raw := request(t, "GET", base+"/v1/providers", nil)
		if status != 200 {
			t.Fatalf("GET /v1/providers = %d %s", status, raw)
		}
		var r resp
		if err := json.Unmarshal(raw, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	create := func() (int, string) {
		status, raw := request(t, "POST", base+"/v1/projects", map[string]any{"name": "p", "folders": []map[string]string{{"path": work}}})
		return status, string(raw)
	}

	if r := get(); r.Connected != 0 || len(r.Providers) != 3 || r.Providers[0].ID != "api" || r.Providers[0].State != "not_connected" || r.Providers[1].ID != "opencode-api" || r.Providers[1].State != "not_connected" || r.Providers[2].ID != "ollama" {
		t.Fatalf("before: %+v", r)
	}
	// A project never waits for a provider: it is created and lists its models as unusable.
	if status, body := create(); status != 201 || strings.Contains(body, `"models_unavailable":[]`) {
		t.Fatalf("create without a provider = %d %s", status, body)
	}

	const key = "sk-ant-SERVELIVEKEYSECRET-123456"
	status, raw := request(t, "PUT", base+"/v1/settings", map[string]any{"set": map[string]any{"ANTHROPIC_API_KEY": key}})
	if status != 200 || strings.Contains(string(raw), "SERVELIVEKEYSECRET") {
		t.Fatalf("PUT = %d %s", status, raw)
	}
	r := get()
	if r.Connected != 1 || r.Providers[0].State != "ready" || r.Suggested.Orchestrator == "" {
		t.Fatalf("after: %+v", r)
	}
	if status, body := create(); status != 201 || !strings.Contains(body, `"models_unavailable":[]`) {
		t.Fatalf("create with the key = %d %s", status, body)
	}
	if _, raw := request(t, "GET", base+"/v1/providers", nil); strings.Contains(string(raw), "SERVELIVEKEYSECRET") {
		t.Fatal("the key is in /v1/providers")
	}

	// And it goes away just as fast.
	if status, raw := request(t, "PUT", base+"/v1/settings", map[string]any{"unset": []string{"ANTHROPIC_API_KEY"}}); status != 200 {
		t.Fatalf("PUT unset = %d %s", status, raw)
	}
	if r := get(); r.Connected != 0 {
		t.Fatalf("after unset: %+v", r)
	}
}

func TestServeOpenCodeLiveSettingsCatalogAndTurn(t *testing.T) {
	emptyEnv(t)
	t.Setenv("HARNESS_NO_BUILTIN_PLUGINS", "1")
	dir := t.TempDir()
	work := t.TempDir()

	var mu sync.Mutex
	var authHeader, chatModel string
	srv := newOpenCodeMockServer(t, func(r *http.Request, body map[string]any) {
		if r.URL.Path == "/chat/completions" {
			mu.Lock()
			authHeader = r.Header.Get("Authorization")
			chatModel, _ = body["model"].(string)
			mu.Unlock()
		}
	})
	defer srv.Close()

	base := startServe(t, dir, "127.0.0.1")

	const ocSecret = "oc-live-secret-987654321"
	status, raw := request(t, "PUT", base+"/v1/settings", map[string]any{"set": map[string]any{
		"OPENCODE_API_KEY":  ocSecret,
		"OPENCODE_BASE_URL": srv.URL,
		"OPENCODE_SDK":      "auto",
	}})
	if status != 200 || strings.Contains(string(raw), ocSecret) {
		t.Fatalf("PUT opencode settings = %d %s", status, raw)
	}

	status, raw = request(t, "GET", base+"/v1/providers", nil)
	if status != 200 || strings.Contains(string(raw), ocSecret) {
		t.Fatalf("GET /v1/providers = %d %s", status, raw)
	}
	var provResp struct {
		Connected int
		Suggested struct{ Orchestrator string }
		Providers []struct {
			ID, State string
			Models    []struct{ ID string }
		}
	}
	if err := json.Unmarshal(raw, &provResp); err != nil {
		t.Fatal(err)
	}
	if provResp.Connected != 1 || !strings.HasPrefix(provResp.Suggested.Orchestrator, "opencode:") {
		t.Fatalf("providers after OPENCODE_API_KEY = %+v", provResp)
	}
	var foundModel bool
	for _, p := range provResp.Providers {
		if p.ID == "opencode-api" && p.State == "ready" {
			for _, m := range p.Models {
				if m.ID == "qwen3-coder" {
					foundModel = true
				}
			}
		}
	}
	if !foundModel {
		t.Fatalf("opencode-api missing fetched qwen3-coder model: %s", raw)
	}

	// Create project with opencode:qwen3-coder and send a message without ANTHROPIC_API_KEY.
	status, raw = request(t, "POST", base+"/v1/projects", map[string]any{
		"name":    "oc-proj",
		"folders": []map[string]string{{"path": work}},
		"models":  map[string]any{"orchestrator": "opencode:qwen3-coder"},
	})
	if status != 201 || !strings.Contains(string(raw), `"models_unavailable":[]`) {
		t.Fatalf("create opencode project = %d %s", status, raw)
	}
	var created struct{ ID string }
	_ = json.Unmarshal(raw, &created)

	status, raw = request(t, "POST", base+"/v1/projects/"+created.ID+"/messages", map[string]any{"text": "hi opencode"})
	if status != 202 {
		t.Fatalf("send opencode message = %d %s", status, raw)
	}
	waitTurnDone(t, base, created.ID)
	mu.Lock()
	gotAuth, gotModel := authHeader, chatModel
	mu.Unlock()
	if gotAuth != "Bearer "+ocSecret || gotModel != "qwen3-coder" {
		t.Fatalf("upstream got auth=%q model=%q", gotAuth, gotModel)
	}
}

func newOpenCodeMockServer(t *testing.T, onCall func(r *http.Request, body map[string]any)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-coder","name":"Qwen3 Coder"},{"id":"gpt-5.2-codex","name":"GPT-5.2 Codex"}]}`))
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if onCall != nil {
			onCall(r, body)
		}
		model, _ := body["model"].(string)
		if r.URL.Path == "/chat/completions" {
			stream, _ := body["stream"].(bool)
			if !stream {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"c1","model":"` + model + `","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}`))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: %s\n\n", `{"id":"c1","model":"`+model+`","choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}`)
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		http.NotFound(w, r)
	}))
}

func waitTurnDone(t *testing.T, base, pid string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		status, raw := request(t, "GET", base+"/v1/projects/"+pid+"/agents", nil)
		if status == 200 {
			var res struct {
				Agents []struct {
					ID, Status string
					Error      *string
				}
			}
			if json.Unmarshal(raw, &res) == nil && len(res.Agents) > 0 {
				a := res.Agents[0]
				if a.Status == "failed" || a.Status == "stopped" {
					t.Fatalf("turn ended with status %s err=%v", a.Status, a.Error)
				}
				if a.Status == "idle" || a.Status == "completed" {
					ms, mraw := request(t, "GET", base+"/v1/projects/"+pid+"/agents/"+a.ID+"/messages", nil)
					if ms == 200 {
						var msgs struct {
							Messages []struct{ Role string }
						}
						if json.Unmarshal(mraw, &msgs) == nil {
							for _, m := range msgs.Messages {
								if m.Role == "assistant" {
									return
								}
							}
						}
					}
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for opencode turn in project %s", pid)
}
