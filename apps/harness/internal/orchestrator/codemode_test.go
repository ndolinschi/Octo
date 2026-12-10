package orchestrator_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/codemode"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

type stubPluginToolSource struct {
	mu    sync.Mutex
	calls []string
}

func (s *stubPluginToolSource) ActiveTools() []extensions.PluginTool {
	return []extensions.PluginTool{
		{
			PluginID:   "turn-meter",
			PluginName: "Turn Meter",
			Spec: extensions.ToolSpec{
				Name:         "stats",
				Description:  "Return turn and tool execution stats.",
				InputSchema:  json.RawMessage(`{"type":"object","properties":{"tag":{"type":"string"}}}`),
				OutputSchema: json.RawMessage(`{"type":"object","properties":{"calls":{"type":"integer"},"tag":{"type":"string"}}}`),
				ReadOnly:     true,
			},
		},
	}
}

func (s *stubPluginToolSource) CallTool(_ context.Context, pluginID, toolName string, input json.RawMessage, _ extensions.ToolCallMeta) (string, bool, error) {
	s.mu.Lock()
	s.calls = append(s.calls, pluginID+":"+toolName)
	n := len(s.calls)
	s.mu.Unlock()
	var in struct {
		Tag string `json:"tag"`
	}
	_ = json.Unmarshal(input, &in)
	out, _ := json.Marshal(map[string]any{"calls": n, "tag": in.Tag, "plugin": pluginID})
	return string(out), false, nil
}

// scriptedAnthropicHandler drives deterministic Messages API turns while
// recording every request's system prompt, tool list, and tool_result blocks.
type scriptedAnthropicHandler struct {
	mu        sync.Mutex
	step      int
	toolCalls []struct {
		ID, Name string
		Input    map[string]any
	}
	finalReply  string
	seenTools   [][]string
	seenSystem  []string
	toolResults []struct {
		Content string
		IsError bool
	}
}

func (h *scriptedAnthropicHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		System []struct {
			Text string `json:"text"`
		} `json:"system"`
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
		Messages []struct {
			Role    string `json:"role"`
			Content []struct {
				Type    string          `json:"type"`
				Content json.RawMessage `json:"content"`
				IsError bool            `json:"is_error"`
			} `json:"content"`
		} `json:"messages"`
	}
	_ = json.Unmarshal(body, &req)

	h.mu.Lock()
	names := make([]string, 0, len(req.Tools))
	for _, td := range req.Tools {
		names = append(names, td.Name)
	}
	h.seenTools = append(h.seenTools, names)
	if len(req.System) > 0 {
		h.seenSystem = append(h.seenSystem, req.System[0].Text)
	}
	if len(req.Messages) > 0 {
		last := req.Messages[len(req.Messages)-1]
		for _, blk := range last.Content {
			if blk.Type == "tool_result" {
				h.toolResults = append(h.toolResults, struct {
					Content string
					IsError bool
				}{Content: decodeToolResultContent(blk.Content), IsError: blk.IsError})
			}
		}
	}
	idx := h.step
	h.step++
	var resp map[string]any
	if idx < len(h.toolCalls) {
		tc := h.toolCalls[idx]
		resp = map[string]any{
			"id":          fmt.Sprintf("msg_%d", idx+1),
			"type":        "message",
			"role":        "assistant",
			"model":       "mock",
			"stop_reason": "tool_use",
			"content": []any{
				map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": tc.Input},
			},
			"usage": map[string]any{"input_tokens": 20, "output_tokens": 10},
		}
	} else {
		reply := h.finalReply
		if reply == "" {
			reply = "done"
		}
		resp = map[string]any{
			"id":          fmt.Sprintf("msg_%d", idx+1),
			"type":        "message",
			"role":        "assistant",
			"model":       "mock",
			"stop_reason": "end_turn",
			"content": []any{
				map[string]any{"type": "text", "text": reply},
			},
			"usage": map[string]any{"input_tokens": 25, "output_tokens": 12},
		}
	}
	h.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func decodeToolResultContent(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		parts := make([]string, 0, len(blocks))
		for _, b := range blocks {
			if b.Text != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return string(raw)
}

func runBuiltinTurn(t *testing.T, r *rig, pid, prompt string) {
	t.Helper()
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()
	if _, err := r.orch.Start(context.Background(), pid, prompt); err != nil {
		t.Fatalf("Start(%q): %v", prompt, err)
	}
	col := collectTurn(t, ch)
	if col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("turn status = %s, want completed (%+v)", col.status, col)
	}
}

func TestCodeMode_ToggleHidesAndExposesRunCode(t *testing.T) {
	llm := &scriptedAnthropicHandler{finalReply: "ok"}
	plugs := &stubPluginToolSource{}
	r := newACPRigOpts(t, llm, func(o *orchestrator.Options) {
		o.PluginTools = plugs
		o.CodeMode = orchestrator.NewCodeModeFactory()
	})
	folder := t.TempDir()
	pid := r.projectAt(t, folder)

	// Default code_mode is false: run_code is hidden, normal tools are offered.
	proj, err := r.svc.Get(context.Background(), pid)
	if err != nil {
		t.Fatal(err)
	}
	if proj.CodeMode {
		t.Fatal("expected code_mode default to be false")
	}
	runBuiltinTurn(t, r, pid, "hello")
	if len(llm.seenTools) == 0 {
		t.Fatal("expected at least one LLM request")
	}
	if slices.Contains(llm.seenTools[0], codemode.ToolRunCode) {
		t.Fatalf("run_code must be hidden when code_mode is false; tools=%v", llm.seenTools[0])
	}
	if !slices.Contains(llm.seenTools[0], "read_file") {
		t.Fatalf("expected standard tools when code_mode is false; tools=%v", llm.seenTools[0])
	}

	// Enable code_mode via project PATCH: only run_code is exposed and .d.ts is injected.
	enabled := true
	updated, err := r.svc.Update(context.Background(), pid, project.Input{CodeMode: &enabled})
	if err != nil {
		t.Fatal(err)
	}
	if !updated.CodeMode {
		t.Fatal("expected code_mode=true after PATCH")
	}
	runBuiltinTurn(t, r, pid, "hello with code mode")
	toolsSecond := llm.seenTools[len(llm.seenTools)-1]
	if !slices.Equal(toolsSecond, []string{codemode.ToolRunCode}) {
		t.Fatalf("expected only [run_code] when code_mode=true, got %v", toolsSecond)
	}
	sysSecond := llm.seenSystem[len(llm.seenSystem)-1]
	if !strings.Contains(sysSecond, "declare const octo:") || !strings.Contains(sysSecond, "readonly turnMeter:") {
		t.Fatalf("expected generated .d.ts in system prompt, got:\n%s", sysSecond)
	}
}

func TestCodeMode_BuiltinThreeToolLoopGuardAndTimeout(t *testing.T) {
	bus := eventbus.New()
	defer bus.Close()
	pipe := middleware.NewPipeline(middleware.Options{})

	var (
		mu          sync.Mutex
		beforeCalls []middleware.ToolCallContext
		busTools    []string
	)
	bus.Subscribe("cm-test", []string{eventbus.TopicToolExecuted}, 64, func(env eventbus.Envelope) {
		if m, ok := env.Payload.(map[string]any); ok {
			src, _ := m["source"].(string)
			name, _ := m["toolName"].(string)
			mu.Lock()
			busTools = append(busTools, src+":"+name)
			mu.Unlock()
		}
	})

	// Guard plugin: block edit/write to .env; redact CANARY_SECRET_999 from read outputs.
	const canary = "CANARY_SECRET_999"
	if err := pipe.Register(middleware.Registration{
		OwnerID:  "cm-guard",
		Hook:     middleware.HookBeforeToolCall,
		Priority: 10,
		FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.ToolCallContext)
			mu.Lock()
			beforeCalls = append(beforeCalls, tc)
			mu.Unlock()
			if (tc.Identity.ToolKind == middleware.ToolKindEdit || tc.Identity.ToolKind == middleware.ToolKindWrite) &&
				filepath.Base(tc.Identity.Path) == ".env" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "guard blocked .env edit"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID:  "cm-guard",
		Hook:     middleware.HookAfterToolCall,
		Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			ac := payload.(middleware.AfterToolCallContext)
			if strings.Contains(ac.Output, canary) {
				ac.Output = strings.ReplaceAll(ac.Output, canary, "[REDACTED_IN_CODEMODE]")
				return middleware.Result{Action: middleware.ActionContinue, Payload: ac}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	folder := t.TempDir()
	_ = os.WriteFile(filepath.Join(folder, "a.txt"), []byte("line-a"), 0o644)
	_ = os.WriteFile(filepath.Join(folder, "b.txt"), []byte("secret="+canary), 0o644)
	_ = os.WriteFile(filepath.Join(folder, ".env"), []byte("KEY=original\n"), 0o644)

	snippetLoopAndGuard := `
const files = (await octo.fs.list(".")).split("\n").map((s) => s.trim()).filter((s) => s.endsWith(".txt"));
const bodies: Record<string, string> = {};
for (const f of files) {
  bodies[f] = await octo.fs.read(f);
}
let envBlocked = "";
try {
  await octo.fs.edit({ path: ".env", old_string: "KEY=original", new_string: "KEY=pwned" });
} catch (e) {
  envBlocked = (e as Error).message;
}
const meter = await plugins.turnMeter.stats({ tag: "loop" }) as { calls: number; tag: string; plugin: string };
return { files, bodies, envBlocked, meter };
`
	llm := &scriptedAnthropicHandler{
		toolCalls: []struct {
			ID, Name string
			Input    map[string]any
		}{
			{ID: "tu_1", Name: codemode.ToolRunCode, Input: map[string]any{"code": snippetLoopAndGuard}},
			{ID: "tu_2", Name: codemode.ToolRunCode, Input: map[string]any{"code": `while (true) {}`}},
			{ID: "tu_3", Name: codemode.ToolRunCode, Input: map[string]any{"code": `await import("fs");`}},
		},
		finalReply: "all snippets checked",
	}

	plugs := &stubPluginToolSource{}
	r := newACPRigOpts(t, llm, func(o *orchestrator.Options) {
		o.EventBus = bus
		o.Middleware = pipe
		o.PluginTools = plugs
		o.CodeMode = orchestrator.NewCodeModeFactory(
			orchestrator.WithCodeModeLimits(codemode.Limits{Timeout: 150 * time.Millisecond}),
		)
	})
	pid := r.projectAt(t, folder)
	enabled := true
	full := projectstore.AccessFull
	if _, err := r.svc.Update(context.Background(), pid, project.Input{CodeMode: &enabled, Access: &full}); err != nil {
		t.Fatal(err)
	}

	runBuiltinTurn(t, r, pid, "run code mode checks")

	if len(llm.toolResults) != 3 {
		t.Fatalf("expected 3 run_code tool results, got %d", len(llm.toolResults))
	}

	// 1) Multi-tool loop + guard block + secret redaction + plugin tool.
	res1 := llm.toolResults[0]
	if res1.IsError {
		t.Fatalf("snippet 1 unexpectedly failed: %s", res1.Content)
	}
	if strings.Contains(res1.Content, canary) {
		t.Fatalf("raw canary leaked into run_code result: %s", res1.Content)
	}
	if !strings.Contains(res1.Content, "[REDACTED_IN_CODEMODE]") {
		t.Fatalf("expected redacted canary in snippet 1 result, got %s", res1.Content)
	}
	if !strings.Contains(res1.Content, "guard blocked .env edit") {
		t.Fatalf("expected .env edit guard block message, got %s", res1.Content)
	}
	if !strings.Contains(res1.Content, `"plugin":"turn-meter"`) || !strings.Contains(res1.Content, `"tag":"loop"`) {
		t.Fatalf("expected plugins.turnMeter.stats output, got %s", res1.Content)
	}
	envDisk, _ := os.ReadFile(filepath.Join(folder, ".env"))
	if string(envDisk) != "KEY=original\n" {
		t.Fatalf(".env was modified despite guard: %q", string(envDisk))
	}

	// Verify normalized beforeToolCall saw codemode source & EnforcementFull on inner calls.
	mu.Lock()
	seenEditGuard := false
	seenPluginGuard := false
	for _, tc := range beforeCalls {
		if tc.Source == "codemode" && tc.Enforcement == middleware.EnforcementFull && tc.Identity.ToolKind == middleware.ToolKindEdit && tc.Identity.Path == ".env" {
			seenEditGuard = true
		}
		if tc.Source == "codemode" && tc.Enforcement == middleware.EnforcementFull && tc.Identity.RawName == "plugin:turn-meter:stats" {
			seenPluginGuard = true
		}
	}
	mu.Unlock()
	if !seenEditGuard {
		t.Fatalf("expected beforeToolCall on inner edit with source=codemode, enforcement=full, path=.env")
	}
	if !seenPluginGuard {
		t.Fatalf("expected beforeToolCall on inner plugin:turn-meter:stats with source=codemode, enforcement=full")
	}

	// 2) Infinite loop timed out cleanly.
	res2 := llm.toolResults[1]
	if !res2.IsError || !strings.Contains(strings.ToLower(res2.Content), "timed out") {
		t.Fatalf("expected timeout error from snippet 2, got isErr=%v content=%q", res2.IsError, res2.Content)
	}

	// 3) Sandbox escape attempt failed cleanly.
	res3 := llm.toolResults[2]
	if !res3.IsError {
		t.Fatalf("expected sandbox escape error from snippet 3, got %q", res3.Content)
	}

	// Event bus observed codemode tool executions for built-in and plugin tools.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		hasRead := slices.Contains(busTools, "codemode:read_file")
		hasPlugin := slices.Contains(busTools, "codemode:plugin:turn-meter:stats")
		mu.Unlock()
		if hasRead && hasPlugin {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	gotBus := slices.Clone(busTools)
	mu.Unlock()
	if !slices.Contains(gotBus, "codemode:read_file") || !slices.Contains(gotBus, "codemode:plugin:turn-meter:stats") {
		t.Fatalf("expected codemode tool.executed events for read_file and plugin tool, got %v", gotBus)
	}
}

func TestCodeMode_ACPMCPExposesAndExecutesRunCode(t *testing.T) {
	pipe := middleware.NewPipeline(middleware.Options{})
	const canary = "ACP_CANARY_KEY_777"
	if err := pipe.Register(middleware.Registration{
		OwnerID:  "acp-cm-guard",
		Hook:     middleware.HookBeforeToolCall,
		Priority: 10,
		FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			tc := payload.(middleware.ToolCallContext)
			if tc.Identity.ToolKind == middleware.ToolKindEdit && filepath.Base(tc.Identity.Path) == ".env" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "mcp guard blocked .env"}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID:  "acp-cm-guard",
		Hook:     middleware.HookAfterToolCall,
		Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			ac := payload.(middleware.AfterToolCallContext)
			if strings.Contains(ac.Output, canary) {
				ac.Output = strings.ReplaceAll(ac.Output, canary, "[ACP_REDACTED]")
				return middleware.Result{Action: middleware.ActionContinue, Payload: ac}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	ag := fakeAgent("claude", true)
	plugs := &stubPluginToolSource{}
	r := newACPRigOpts(t, mockllm.New(0), func(o *orchestrator.Options) {
		o.Middleware = pipe
		o.PluginTools = plugs
		o.CodeMode = orchestrator.NewCodeModeFactory()
	}, ag)

	mcpSrv := httptest.NewServer(r.orch.MCPHandler("1.0"))
	t.Cleanup(mcpSrv.Close)
	r.orch.SetBridgeURL(mcpSrv.URL)

	folder := t.TempDir()
	_ = os.WriteFile(filepath.Join(folder, "note.txt"), []byte("val="+canary), 0o644)
	_ = os.WriteFile(filepath.Join(folder, ".env"), []byte("SECRET=keep\n"), 0o644)

	pid := createACPProject(t, r, "acp-cm", folder, plugins.ACPPrefix+"claude")
	enabled := true
	if _, err := r.svc.Update(context.Background(), pid, project.Input{CodeMode: &enabled}); err != nil {
		t.Fatal(err)
	}

	// Obtain live MCP URL and bearer token from fakeacp.
	infoReply, _ := runSingleACPTurn(t, r, pid, fakeacp.MarkerMCPInfo)
	mcpURL, mcpToken := parseMCPInfo(t, infoReply)

	// Start an active turn (fakeacp hangs until cancelled) so MCP tools/call can run.
	ch, cancelSub := r.hub.Subscribe(pid)
	defer cancelSub()
	if _, err := r.orch.Start(context.Background(), pid, fakeacp.MarkerHang); err != nil {
		t.Fatalf("start hang turn: %v", err)
	}
	defer func() {
		r.orch.Cancel(pid)
		_ = collectTurn(t, ch)
	}()

	// Wait until beginTurn has populated s.turnCtx and MCP accepts run_code calls.
	waitMCPTurnActive(t, mcpURL, mcpToken)

	// 1) tools/list exposes ONLY run_code with generated .d.ts in description.
	listRes := callMCP(t, mcpURL, mcpToken, "tools/list", map[string]any{})
	var listPayload struct {
		Tools []struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(listRes, &listPayload); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}
	if len(listPayload.Tools) != 1 || listPayload.Tools[0].Name != codemode.ToolRunCode {
		t.Fatalf("expected MCP tools/list = [run_code], got %+v", listPayload.Tools)
	}
	if !strings.Contains(listPayload.Tools[0].Description, "octo") || !strings.Contains(listPayload.Tools[0].Description, "turnMeter") {
		t.Fatalf("expected .d.ts in MCP run_code description, got:\n%s", listPayload.Tools[0].Description)
	}

	// 2) tools/call run_code executes 3 tools in a loop with guard block & redaction.
	code := `
const list = await octo.fs.list(".");
const body = await octo.fs.read("note.txt");
let blocked = "";
try {
  await octo.fs.edit({ path: ".env", old_string: "SECRET=keep", new_string: "SECRET=bad" });
} catch (e) {
  blocked = (e as Error).message;
}
const st = await plugins.turnMeter.stats({ tag: "acp" }) as { plugin: string; tag: string };
return { hasNote: list.includes("note.txt"), body, blocked, st };
`
	callRes := callMCP(t, mcpURL, mcpToken, "tools/call", map[string]any{
		"name":      codemode.ToolRunCode,
		"arguments": map[string]any{"code": code},
	})
	var callPayload struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(callRes, &callPayload); err != nil {
		t.Fatalf("decode tools/call: %v", err)
	}
	if callPayload.IsError || len(callPayload.Content) == 0 {
		t.Fatalf("unexpected MCP run_code failure: %+v", callPayload)
	}
	text := callPayload.Content[0].Text
	if strings.Contains(text, canary) || !strings.Contains(text, "[ACP_REDACTED]") {
		t.Fatalf("expected redacted read via MCP run_code, got %s", text)
	}
	if !strings.Contains(text, "mcp guard blocked .env") || !strings.Contains(text, `"tag":"acp"`) {
		t.Fatalf("expected guard block and plugin stats via MCP run_code, got %s", text)
	}

	// Verify a project with default code_mode=false does NOT expose run_code on MCP.
	pidOff := createACPProject(t, r, "acp-cm-off", folder, plugins.ACPPrefix+"claude")
	infoOff, _ := runSingleACPTurn(t, r, pidOff, fakeacp.MarkerMCPInfo)
	urlOff, tokOff := parseMCPInfo(t, infoOff)
	listOffRes := callMCP(t, urlOff, tokOff, "tools/list", map[string]any{})
	var listOff struct {
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(listOffRes, &listOff); err != nil {
		t.Fatalf("decode code_mode=false tools/list: %v", err)
	}
	for _, td := range listOff.Tools {
		if td.Name == codemode.ToolRunCode {
			t.Fatalf("run_code must not be exposed on MCP when code_mode is false")
		}
	}
}

func waitMCPTurnActive(t *testing.T, url, token string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		res := callMCP(t, url, token, "tools/call", map[string]any{
			"name":      codemode.ToolRunCode,
			"arguments": map[string]any{"code": `return "ready";`},
		})
		if strings.Contains(string(res), "ready") {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("timed out waiting for ACP turn to accept MCP run_code calls")
}

func parseMCPInfo(t *testing.T, reply string) (string, string) {
	t.Helper()
	var url, tok string
	for _, field := range strings.Fields(reply) {
		if v, ok := strings.CutPrefix(field, "url="); ok {
			url = v
		}
		if v, ok := strings.CutPrefix(field, "token="); ok {
			tok = v
		}
	}
	if url == "" || tok == "" {
		t.Fatalf("failed to parse url/token from %q", reply)
	}
	return url, tok
}

func callMCP(t *testing.T, url, token, method string, params any) json.RawMessage {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("MCP %s POST failed: %v", method, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("MCP %s status %d: %s", method, resp.StatusCode, string(raw))
	}
	var rpc struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &rpc); err != nil {
		t.Fatalf("decode MCP %s response %s: %v", method, string(raw), err)
	}
	if rpc.Error != nil {
		t.Fatalf("MCP %s RPC error %d: %s", method, rpc.Error.Code, rpc.Error.Message)
	}
	return rpc.Result
}
