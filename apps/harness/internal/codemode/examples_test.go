package codemode

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSandbox_ContextCancelAndMicrotaskLoop(t *testing.T) {
	t.Parallel()
	engine := NewQuickJSEngine()

	// Context cancellation during a blocking tool call propagates context.Canceled promptly.
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	go func() {
		<-started
		cancel()
	}()
	_, err := engine.Run(ctx, ExecRequest{
		Code:     `return await octo.fs.read("slow.txt");`,
		Builtins: sampleBuiltins(),
		Invoker: ToolInvokerFunc(func(callCtx context.Context, _ ToolInvocation) (ToolOutcome, error) {
			close(started)
			<-callCtx.Done()
			return ToolOutcome{}, callCtx.Err()
		}),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// Self-feeding microtask loop hits timeout without hanging.
	start := time.Now()
	_, err = engine.Run(context.Background(), ExecRequest{
		Code: `
const spin = (): Promise<void> => Promise.resolve().then(spin);
await spin();
`,
		Timeout: 150 * time.Millisecond,
		Limits:  Limits{Timeout: 150 * time.Millisecond},
	})
	if err == nil || (!errors.Is(err, ErrTimeout) && !errors.Is(err, ErrRuntime)) {
		t.Fatalf("expected timeout or aborted-drain error, got %v", err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("microtask loop took too long: %s", time.Since(start))
	}
}

func TestExamplePlugins_ManifestsAndTurnMeterRoundTrip(t *testing.T) {
	t.Parallel()
	repoRoot := filepath.Join("..", "..", "..", "..")

	// Validate mods-pack plugin.json structure against locked contract.
	modsPath := filepath.Join(repoRoot, "examples", "plugins", "mods-pack", "plugin.json")
	modsRaw, err := os.ReadFile(modsPath)
	if err != nil {
		t.Fatalf("read mods-pack plugin.json: %v", err)
	}
	var modsManifest struct {
		APIVersion  string   `json:"apiVersion"`
		ID          string   `json:"id"`
		Permissions []string `json:"permissions"`
		Modes       []struct {
			ID         string `json:"id"`
			Name       string `json:"name"`
			BaseMode   string `json:"baseMode"`
			ToolPolicy struct {
				Allow []struct {
					ToolKind string   `json:"toolKind"`
					Paths    []string `json:"paths"`
				} `json:"allow"`
				Deny []struct {
					ToolKind string `json:"toolKind"`
				} `json:"deny"`
				Ask []struct {
					ToolKind string `json:"toolKind"`
				} `json:"ask"`
			} `json:"toolPolicy"`
		} `json:"modes"`
	}
	if err := json.Unmarshal(modsRaw, &modsManifest); err != nil {
		t.Fatalf("unmarshal mods-pack: %v", err)
	}
	if modsManifest.APIVersion != "octo.plugin/v1" || len(modsManifest.Modes) != 3 {
		t.Fatalf("unexpected mods-pack manifest: apiVersion=%q modes=%d", modsManifest.APIVersion, len(modsManifest.Modes))
	}

	// Validate turn-meter plugin.json and run its real Node backend via QuickJSEngine.
	tmDir := filepath.Join(repoRoot, "examples", "plugins", "turn-meter")
	tmRaw, err := os.ReadFile(filepath.Join(tmDir, "plugin.json"))
	if err != nil {
		t.Fatalf("read turn-meter plugin.json: %v", err)
	}
	var tmManifest struct {
		APIVersion  string   `json:"apiVersion"`
		ID          string   `json:"id"`
		Permissions []string `json:"permissions"`
		Tools       []struct {
			Name         string          `json:"name"`
			Description  string          `json:"description"`
			InputSchema  json.RawMessage `json:"inputSchema"`
			OutputSchema json.RawMessage `json:"outputSchema"`
			ReadOnly     bool            `json:"readOnly"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(tmRaw, &tmManifest); err != nil {
		t.Fatalf("unmarshal turn-meter: %v", err)
	}
	if tmManifest.APIVersion != "octo.plugin/v1" || tmManifest.ID != "turn-meter" || len(tmManifest.Tools) != 3 {
		t.Fatalf("unexpected turn-meter manifest: %+v", tmManifest)
	}

	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed; skipping live turn-meter backend test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodePath, "backend/index.mjs")
	cmd.Dir = tmDir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start node backend: %v", err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	reader := bufio.NewReader(stdout)
	nextID := 0
	sendRPC := func(method string, params any) json.RawMessage {
		nextID++
		frame, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": nextID, "method": method, "params": params})
		if _, err := io.WriteString(stdin, string(frame)+"\n"); err != nil {
			t.Fatalf("write rpc %s: %v", method, err)
		}
		line, err := reader.ReadBytes('\n')
		if err != nil {
			t.Fatalf("read rpc %s: %v", method, err)
		}
		var resp struct {
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(line, &resp); err != nil {
			t.Fatalf("decode rpc %s: %v", method, err)
		}
		if resp.Error != nil {
			t.Fatalf("rpc %s error: %s", method, resp.Error.Message)
		}
		return resp.Result
	}
	sendNotify := func(method string, params any) {
		frame, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
		if _, err := io.WriteString(stdin, string(frame)+"\n"); err != nil {
			t.Fatalf("write notify %s: %v", method, err)
		}
	}

	_ = sendRPC("plugin/initialize", map[string]any{"pluginId": "turn-meter", "version": "1.0.0", "config": map[string]any{"maxRecent": 10}})
	sendNotify("event/deliver", map[string]any{"event": map[string]any{"type": "harness.turn.started"}})
	sendNotify("event/deliver", map[string]any{"event": map[string]any{
		"type":    "harness.tool.executed",
		"payload": map[string]any{"toolName": "read_file", "isError": false, "durationMs": 15, "source": "codemode"},
	}})

	pluginTools := make([]PluginTool, 0, len(tmManifest.Tools))
	for _, spec := range tmManifest.Tools {
		pluginTools = append(pluginTools, PluginTool{
			PluginID:     tmManifest.ID,
			ToolName:     spec.Name,
			Description:  spec.Description,
			InputSchema:  spec.InputSchema,
			OutputSchema: spec.OutputSchema,
			ReadOnly:     spec.ReadOnly,
		})
	}

	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		resRaw := sendRPC("tool/call", map[string]any{
			"name":  call.ToolName,
			"input": call.Input,
		})
		var env struct {
			Output  json.RawMessage `json:"output"`
			IsError bool            `json:"isError"`
		}
		if err := json.Unmarshal(resRaw, &env); err != nil {
			return ToolOutcome{Output: err.Error(), IsError: true}, nil
		}
		return ToolOutcome{Output: string(env.Output), IsJSON: true, IsError: env.IsError}, nil
	})

	res, err := NewQuickJSEngine().Run(ctx, ExecRequest{
		Code: `
const before = await plugins.turnMeter.stats({ includeRecent: true }) as { turnsStarted: number; toolCalls: number; recent: unknown[] };
const top = await plugins.turnMeter.topTools({ limit: 3 }) as { tools: { name: string; calls: number }[] };
const cleared = await plugins.turnMeter.reset() as { reset: boolean };
const after = await plugins.turnMeter.stats() as { toolCalls: number };
return {
  turnsStarted: before.turnsStarted,
  beforeCalls: before.toolCalls,
  recentLen: before.recent.length,
  topTool: top.tools[0]?.name ?? "",
  cleared: cleared.reset,
  afterCalls: after.toolCalls,
};
`,
		Plugins: pluginTools,
		Invoker: invoker,
	})
	if err != nil {
		t.Fatalf("QuickJS run against turn-meter backend failed: %v", err)
	}
	var got struct {
		TurnsStarted int    `json:"turnsStarted"`
		BeforeCalls  int    `json:"beforeCalls"`
		RecentLen    int    `json:"recentLen"`
		TopTool      string `json:"topTool"`
		Cleared      bool   `json:"cleared"`
		AfterCalls   int    `json:"afterCalls"`
	}
	if err := json.Unmarshal([]byte(res.Value), &got); err != nil {
		t.Fatalf("decode result %q: %v", res.Value, err)
	}
	if got.TurnsStarted != 1 || got.BeforeCalls != 1 || got.RecentLen != 1 || got.TopTool != "read_file" || !got.Cleared || got.AfterCalls != 0 {
		t.Fatalf("unexpected turn-meter round-trip result: %+v", got)
	}
	_ = sendRPC("plugin/shutdown", map[string]any{})
}
