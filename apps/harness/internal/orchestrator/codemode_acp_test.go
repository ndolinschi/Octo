package orchestrator_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/codemode"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
)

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
	rawText := callPayload.Content[0].Text
	text := codemode.RunCodeResultText(rawText)
	if strings.Contains(text, canary) || !strings.Contains(text, "[ACP_REDACTED]") {
		t.Fatalf("expected redacted read via MCP run_code, got %s", text)
	}
	if !strings.Contains(text, "mcp guard blocked .env") || !strings.Contains(text, `"tag":"acp"`) {
		t.Fatalf("expected guard block and plugin stats via MCP run_code, got %s", text)
	}
	if parsed, ok := codemode.ParseRunCodeToolResult(rawText); !ok || parsed.APICallLog.Total < 1 {
		t.Fatalf("expected structured apiCallLog in MCP run_code result, ok=%v total=%d", ok, parsed.APICallLog.Total)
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
