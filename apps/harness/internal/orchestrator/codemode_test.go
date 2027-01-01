package orchestrator_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/codemode"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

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
	text1 := codemode.RunCodeResultText(res1.Content)
	if res1.IsError {
		t.Fatalf("snippet 1 unexpectedly failed: %s", text1)
	}
	if strings.Contains(text1, canary) {
		t.Fatalf("raw canary leaked into run_code result: %s", text1)
	}
	if !strings.Contains(text1, "[REDACTED_IN_CODEMODE]") {
		t.Fatalf("expected redacted canary in snippet 1 result, got %s", text1)
	}
	if !strings.Contains(text1, "guard blocked .env edit") {
		t.Fatalf("expected .env edit guard block message, got %s", text1)
	}
	if !strings.Contains(text1, `"plugin":"turn-meter"`) || !strings.Contains(text1, `"tag":"loop"`) {
		t.Fatalf("expected plugins.turnMeter.stats output, got %s", text1)
	}
	if parsed, ok := codemode.ParseRunCodeToolResult(res1.Content); !ok || parsed.APICallLog.Total < 3 {
		t.Fatalf("expected apiCallLog with inner calls, got ok=%v total=%d", ok, parsed.APICallLog.Total)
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
	text2 := codemode.RunCodeResultText(res2.Content)
	if !res2.IsError || !strings.Contains(strings.ToLower(text2), "timed out") {
		t.Fatalf("expected timeout error from snippet 2, got isErr=%v content=%q", res2.IsError, text2)
	}

	// 3) Sandbox escape attempt failed cleanly.
	res3 := llm.toolResults[2]
	if !res3.IsError {
		t.Fatalf("expected sandbox escape error from snippet 3, got %q", codemode.RunCodeResultText(res3.Content))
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
