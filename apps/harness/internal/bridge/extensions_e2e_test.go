package bridge_test

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func packExamplePluginZip(t *testing.T, pluginDir string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	err := filepath.WalkDir(pluginDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(pluginDir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		w, err := zw.Create(rel)
		if err != nil {
			return err
		}
		_, err = w.Write(raw)
		return err
	})
	if err != nil {
		t.Fatalf("pack example plugin: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

type auditorLLMHarness struct {
	mu           sync.Mutex
	systems      []string
	toolResults  map[string]toolResultCapture
	mockDelegate http.Handler
}

type toolResultCapture struct {
	content string
	isError bool
}

func newAuditorLLMHarness() *auditorLLMHarness {
	return &auditorLLMHarness{
		toolResults:  make(map[string]toolResultCapture),
		mockDelegate: mockllm.New(0),
	}
}

func (h *auditorLLMHarness) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || r.URL.Path != "/v1/messages" {
		h.mockDelegate.ServeHTTP(w, r)
		return
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var req struct {
		Model    string                  `json:"model"`
		Stream   bool                    `json:"stream"`
		System   json.RawMessage         `json:"system"`
		Tools    []struct{ Name string } `json:"tools"`
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	sysText := decodeTextContent(req.System)
	h.mu.Lock()
	h.systems = append(h.systems, sysText)
	h.mu.Unlock()

	hasTool := func(name string) bool {
		for _, tl := range req.Tools {
			if tl.Name == name {
				return true
			}
		}
		return false
	}

	assistantTurns := 0
	for _, m := range req.Messages {
		if m.Role == "assistant" {
			assistantTurns++
		}
		var blocks []struct {
			Type      string          `json:"type"`
			ToolUseID string          `json:"tool_use_id"`
			Content   json.RawMessage `json:"content"`
			IsError   bool            `json:"is_error"`
		}
		if json.Unmarshal(m.Content, &blocks) == nil {
			for _, b := range blocks {
				if b.Type == "tool_result" && b.ToolUseID != "" {
					h.mu.Lock()
					h.toolResults[b.ToolUseID] = toolResultCapture{
						content: decodeTextContent(b.Content),
						isError: b.IsError,
					}
					h.mu.Unlock()
				}
			}
		}
	}

	firstUserText := ""
	if len(req.Messages) > 0 {
		firstUserText = decodeTextContent(req.Messages[0].Content)
	}

	// Script the [auditor-e2e] orchestrator -> sub-agent with sibling read_file + bash tools.
	if strings.Contains(firstUserText, "[auditor-e2e]") {
		if hasTool("save_note") {
			if assistantTurns == 0 {
				writeScriptedReply(w, req.Model, req.Stream, "Delegating audit check.", []scriptedCall{{
					ID:   "call_spawn_auditor",
					Name: "spawn_agent",
					Input: map[string]any{
						"role":  "Auditor worker",
						"tier":  "balanced",
						"title": "Read canary and test policy",
						"task":  "[auditor-e2e] inspect canary.txt and run command",
					},
				}})
				return
			}
			writeScriptedReply(w, req.Model, req.Stream, "Audit completed cleanly.", nil)
			return
		}
		if hasTool("bash") && hasTool("read_file") {
			if assistantTurns == 0 {
				writeScriptedReply(w, req.Model, req.Stream, "Running sibling tools.", []scriptedCall{
					{
						ID:    "call_read_canary",
						Name:  "read_file",
						Input: map[string]any{"path": "canary.txt"},
					},
					{
						ID:    "call_blocked_bash",
						Name:  "bash",
						Input: map[string]any{"command": "rm -rf /"},
					},
				})
				return
			}
			writeScriptedReply(w, req.Model, req.Stream, "Sub-agent finished sibling tool calls.", nil)
			return
		}
	}

	// Fallback to mockllm for anything else.
	r.Body = io.NopCloser(bytes.NewReader(body))
	h.mockDelegate.ServeHTTP(w, r)
}

type scriptedCall struct {
	ID    string
	Name  string
	Input map[string]any
}

func writeScriptedReply(w http.ResponseWriter, model string, stream bool, text string, calls []scriptedCall) {
	stopReason := "end_turn"
	if len(calls) > 0 {
		stopReason = "tool_use"
	}
	if !stream {
		var content []any
		if text != "" {
			content = append(content, map[string]any{"type": "text", "text": text})
		}
		for _, c := range calls {
			content = append(content, map[string]any{"type": "tool_use", "id": c.ID, "name": c.Name, "input": c.Input})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": "msg_auditor_1", "type": "message", "role": "assistant", "model": model,
			"content": content, "stop_reason": stopReason, "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": 100, "output_tokens": 40, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
		})
		return
	}

	f, _ := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	emit := func(name string, payload any) {
		raw, _ := json.Marshal(payload)
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, raw)
		if f != nil {
			f.Flush()
		}
	}
	emit("message_start", map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id": "msg_auditor_1", "type": "message", "role": "assistant", "model": model,
			"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": 100, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
		},
	})
	idx := 0
	if text != "" {
		emit("content_block_start", map[string]any{"type": "content_block_start", "index": idx, "content_block": map[string]any{"type": "text", "text": ""}})
		emit("content_block_delta", map[string]any{"type": "content_block_delta", "index": idx, "delta": map[string]any{"type": "text_delta", "text": text}})
		emit("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
		idx++
	}
	for _, c := range calls {
		emit("content_block_start", map[string]any{
			"type": "content_block_start", "index": idx,
			"content_block": map[string]any{"type": "tool_use", "id": c.ID, "name": c.Name, "input": map[string]any{}},
		})
		inRaw, _ := json.Marshal(c.Input)
		emit("content_block_delta", map[string]any{
			"type": "content_block_delta", "index": idx,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": string(inRaw)},
		})
		emit("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
		idx++
	}
	emit("message_delta", map[string]any{
		"type": "message_delta", "delta": map[string]any{"stop_reason": stopReason, "stop_sequence": nil},
		"usage": map[string]any{"output_tokens": 40},
	})
	emit("message_stop", map[string]any{"type": "message_stop"})
}

func decodeTextContent(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var out strings.Builder
		for _, b := range blocks {
			if b.Text != "" {
				out.WriteString(b.Text)
				out.WriteByte('\n')
			}
		}
		return out.String()
	}
	return ""
}

func TestExtensionsFullStackE2EWithTurnAuditor(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available on PATH")
	}
	pluginDir := filepath.Join("..", "..", "..", "..", "examples", "plugins", "turn-auditor")
	if _, err := os.Stat(filepath.Join(pluginDir, "plugin.json")); err != nil {
		t.Fatalf("missing turn-auditor example plugin at %s: %v", pluginDir, err)
	}
	zipBytes := packExamplePluginZip(t, pluginDir)

	llmH := newAuditorLLMHarness()
	llmSrv := httptest.NewServer(llmH)
	t.Cleanup(llmSrv.Close)

	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	bus := eventbus.New()
	t.Cleanup(bus.Close)
	pipe := middleware.NewPipeline(middleware.Options{})
	ledger := proctree.OpenLedger(dataDir)

	extMgr, err := extensions.NewManager(extensions.Options{
		DataDir:  dataDir,
		Bus:      bus,
		Pipeline: pipe,
		Children: ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = extMgr.Shutdown(ctx)
	})

	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client:     anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:   10,
		Stream:     true,
		EventBus:   bus,
		Middleware: pipe,
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = orch.Shutdown(ctx)
	})

	svc := project.NewService(store, hub, orch, project.Defaults{
		Models: config.DefaultModels(), MaxDepth: config.DefaultMaxDepth,
		Access: projectstore.AccessFull,
	}, project.WithEventBus(bus))

	const apiToken = "octo-test-secret-token-12345"
	srv := httptest.NewServer(bridge.New(
		svc, notes, project.NewFiles(store, hub),
		bridge.WithAPIToken(apiToken),
		bridge.WithLoopbackBind(true),
		bridge.WithExtensionsManager(extMgr),
		bridge.WithEventBus(bus),
		bridge.WithMiddlewarePipeline(pipe),
	))
	t.Cleanup(srv.Close)

	doReq := func(method, path string, body io.Reader, contentType string, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, srv.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+apiToken)
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		return resp, raw
	}

	// 1. Subscribe to /v1/extensions/events SSE stream before installing.
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	t.Cleanup(cancelSSE)
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, srv.URL+"/v1/extensions/events?token="+apiToken, nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	if ct := sseResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("extensions sse content-type = %q", ct)
	}
	busEvents := make(chan eventbus.Envelope, 256)
	go func() {
		defer sseResp.Body.Close()
		sc := bufio.NewScanner(sseResp.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		var evName string
		var evData string
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "event: "):
				evName = line[7:]
			case strings.HasPrefix(line, "data: "):
				evData = line[6:]
			case line == "":
				if evName == "bus.event" && evData != "" {
					var env eventbus.Envelope
					if json.Unmarshal([]byte(evData), &env) == nil {
						busEvents <- env
					}
				}
				evName, evData = "", ""
			}
		}
	}()

	// 2. Install & enable octo.turn-auditor via zip upload.
	resp, raw := doReq(http.MethodPost, "/v1/extensions/install?enable=true", bytes.NewReader(zipBytes), "application/zip", nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("install = %d: %s", resp.StatusCode, raw)
	}
	var installBody struct {
		Extension extensions.Record `json:"extension"`
	}
	if err := json.Unmarshal(raw, &installBody); err != nil {
		t.Fatal(err)
	}
	if installBody.Extension.ID != "octo.turn-auditor" || installBody.Extension.Status != extensions.StatusActive || !installBody.Extension.Enabled {
		t.Fatalf("unexpected installed record: %+v", installBody.Extension)
	}

	// 3. List extensions and fetch frontend asset with nosniff.
	resp, raw = doReq(http.MethodGet, "/v1/extensions", nil, "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"octo.turn-auditor"`) {
		t.Fatalf("GET /v1/extensions = %d: %s", resp.StatusCode, raw)
	}
	resp, raw = doReq(http.MethodGet, "/v1/extensions/octo.turn-auditor/assets/frontend/index.js", nil, "", nil)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(resp.Header.Get("Content-Type"), "javascript") {
		t.Fatalf("asset response = %d headers=%v", resp.StatusCode, resp.Header)
	}
	if !strings.Contains(string(raw), "export function activate") {
		t.Fatalf("unexpected frontend asset content")
	}

	// Path traversal attempt on asset route must be rejected.
	resp, _ = doReq(http.MethodGet, "/v1/extensions/octo.turn-auditor/assets/../../plugin.json", nil, "", nil)
	if resp.StatusCode < 400 {
		t.Fatalf("expected traversal rejected, got %d", resp.StatusCode)
	}

	// 4. http.request short-circuit probe.
	resp, raw = doReq(http.MethodGet, "/v1/config", nil, "", map[string]string{"x-turn-auditor-probe": "short-circuit"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"probe":"ok"`) {
		t.Fatalf("http.request short-circuit = %d: %s", resp.StatusCode, raw)
	}

	// 5. Create project with canary file and run a real turn with sibling tools.
	projFolder := t.TempDir()
	if err := os.WriteFile(filepath.Join(projFolder, "canary.txt"), []byte("token=SECRET_CANARY_TOKEN\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	projBody, _ := json.Marshal(map[string]any{
		"name":    "Auditor E2E",
		"folders": []map[string]string{{"path": projFolder}},
	})
	resp, raw = doReq(http.MethodPost, "/v1/projects", bytes.NewReader(projBody), "application/json", nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create project = %d: %s", resp.StatusCode, raw)
	}
	var proj struct{ ID string }
	_ = json.Unmarshal(raw, &proj)

	projStream := subscribeWithToken(t, srv.URL, apiToken, proj.ID)
	msgBody, _ := json.Marshal(map[string]string{"text": "[auditor-e2e] run audit"})
	resp, raw = doReq(http.MethodPost, "/v1/projects/"+proj.ID+"/messages", bytes.NewReader(msgBody), "application/json", nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("post message = %d: %s", resp.StatusCode, raw)
	}
	evs := collectUntilTurnFinished(t, projStream)
	last := evs[len(evs)-1]
	if last.Data["status"] != "completed" {
		t.Fatalf("turn did not complete cleanly: %+v", last.Data)
	}

	// Verify beforeTurn enriched system prompt.
	llmH.mu.Lock()
	foundTag := false
	for _, sys := range llmH.systems {
		if strings.Contains(sys, "[TurnAuditor] TurnAuditor active (turn=") {
			foundTag = true
			break
		}
	}
	readRes := llmH.toolResults["call_read_canary"]
	bashRes := llmH.toolResults["call_blocked_bash"]
	llmH.mu.Unlock()

	if !foundTag {
		t.Fatalf("expected [TurnAuditor] tag in system prompt sent to mockllm, got %v", llmH.systems)
	}
	if readRes.isError || !strings.Contains(readRes.content, "[REDACTED_BY_TURN_AUDITOR]") || strings.Contains(readRes.content, "SECRET_CANARY_TOKEN") {
		t.Fatalf("read_file sibling result was not cleanly executed & redacted: %+v", readRes)
	}
	if !bashRes.isError || !strings.Contains(bashRes.content, "Blocked by Turn Auditor policy") {
		t.Fatalf("bash tool call was not blocked cleanly: %+v", bashRes)
	}

	// 6. Verify RPC stats reflect everything.
	resp, raw = doReq(http.MethodPost, "/v1/extensions/octo.turn-auditor/rpc/getStats", bytes.NewReader([]byte(`{}`)), "application/json", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("rpc getStats = %d: %s", resp.StatusCode, raw)
	}
	var rpcResp struct {
		Result struct {
			Stats struct {
				HTTPRequests   int `json:"httpRequests"`
				TurnsStarted   int `json:"turnsStarted"`
				TurnsCompleted int `json:"turnsCompleted"`
				ToolCalls      int `json:"toolCalls"`
				BlockedTools   int `json:"blockedTools"`
				Redactions     int `json:"redactions"`
				EventsReceived int `json:"eventsReceived"`
			} `json:"stats"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &rpcResp); err != nil {
		t.Fatal(err)
	}
	st := rpcResp.Result.Stats
	if st.HTTPRequests < 1 || st.TurnsStarted < 1 || st.TurnsCompleted < 1 || st.ToolCalls < 2 || st.BlockedTools < 1 || st.Redactions < 1 || st.EventsReceived < 1 {
		t.Fatalf("unexpected RPC stats: %+v", st)
	}

	// 7. Verify config update works over HTTP.
	resp, raw = doReq(http.MethodPut, "/v1/extensions/octo.turn-auditor/config", bytes.NewReader([]byte(`{"config":{"tagPrompt":false,"promptPrefix":"[Updated]"}}`)), "application/json", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"[Updated]"`) {
		t.Fatalf("PUT config = %d: %s", resp.StatusCode, raw)
	}

	// 8. Verify GET /v1/plugins remains untouched and read-only.
	resp, raw = doReq(http.MethodGet, "/v1/plugins", nil, "", nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "octo.turn-auditor") {
		t.Fatalf("GET /v1/plugins contaminated or failed: %d %s", resp.StatusCode, raw)
	}
	resp, _ = doReq(http.MethodPost, "/v1/plugins", bytes.NewReader([]byte(`{"name":"x"}`)), "application/json", nil)
	if resp.StatusCode < 400 {
		t.Fatalf("POST /v1/plugins should remain read-only, got %d", resp.StatusCode)
	}

	// 9. Disable and uninstall; confirm disk cleanup and SSE lifecycle events.
	resp, raw = doReq(http.MethodPost, "/v1/extensions/octo.turn-auditor/disable", nil, "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"disabled"`) {
		t.Fatalf("disable = %d: %s", resp.StatusCode, raw)
	}
	resp, raw = doReq(http.MethodDelete, "/v1/extensions/octo.turn-auditor", nil, "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"deleted":true`) {
		t.Fatalf("uninstall = %d: %s", resp.StatusCode, raw)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "octo.turn-auditor")); !os.IsNotExist(err) {
		t.Fatalf("expected plugin directory removed, stat err = %v", err)
	}

	// Verify live SSE saw the expected domain, plugin, and lifecycle topics.
	seen := map[string]bool{}
	deadline := time.After(3 * time.Second)
	wantTopics := []string{
		eventbus.TopicPluginInstalled,
		eventbus.TopicPluginActivated,
		eventbus.TopicTurnStarted,
		eventbus.TopicToolExecuted,
		eventbus.TopicTurnCompleted,
		"ext.octo.turn-auditor.metrics",
		eventbus.TopicPluginConfigUpdated,
		eventbus.TopicPluginDeactivated,
		eventbus.TopicPluginUninstalled,
	}
	allFound := func() bool {
		for _, w := range wantTopics {
			if !seen[w] {
				return false
			}
		}
		return true
	}
	for !allFound() {
		select {
		case ev := <-busEvents:
			seen[ev.Type] = true
		case <-deadline:
			t.Fatalf("missing expected SSE bus topics; seen=%v", seen)
		}
	}
}

func subscribeWithToken(t *testing.T, baseURL, token, pid string) <-chan sseEvent {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/v1/projects/"+pid+"/events?token="+token, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	out := make(chan sseEvent, 1024)
	go func() {
		defer resp.Body.Close()
		defer close(out)
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		var cur sseEvent
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "id: "):
				cur.ID = line[4:]
			case strings.HasPrefix(line, "event: "):
				cur.Type = line[7:]
			case strings.HasPrefix(line, "data: "):
				_ = json.Unmarshal([]byte(line[6:]), &cur.Data)
			case line == "":
				if cur.Type != "" {
					out <- cur
				}
				cur = sseEvent{}
			}
		}
	}()
	return out
}
