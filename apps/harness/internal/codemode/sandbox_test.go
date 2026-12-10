package codemode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func sampleBuiltins() []ToolDescriptor {
	return []ToolDescriptor{
		{Name: "list_dir", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}}}`)},
		{Name: "read_file", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["path"]}`)},
		{Name: "write_file", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}`)},
		{Name: "bash", InputSchema: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`)},
	}
}

func samplePlugins() []PluginTool {
	return []PluginTool{
		{
			PluginID:     "turn-meter",
			ToolName:     "stats",
			InputSchema:  json.RawMessage(`{"type":"object","properties":{"includeRecent":{"type":"boolean"}}}`),
			OutputSchema: json.RawMessage(`{"type":"object","properties":{"calls":{"type":"integer"}}}`),
		},
	}
}

func TestSandbox_ThreeToolsInLoopWithTypeScript(t *testing.T) {
	t.Parallel()
	files := map[string]string{
		"a.txt": "alpha=10",
		"b.txt": "beta=20",
	}
	var seen []ToolInvocation
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		seen = append(seen, call)
		switch call.RawName {
		case "list_dir":
			return ToolOutcome{Output: "a.txt\nb.txt"}, nil
		case "read_file":
			var in struct{ Path string }
			_ = json.Unmarshal(call.Input, &in)
			if content, ok := files[in.Path]; ok {
				return ToolOutcome{Output: content}, nil
			}
			return ToolOutcome{Output: "file not found", IsError: true}, nil
		case "plugin:turn-meter:stats":
			return ToolOutcome{Output: fmt.Sprintf(`{"calls":%d,"source":"turn-meter"}`, len(seen)), IsJSON: true}, nil
		default:
			return ToolOutcome{Output: "unexpected tool " + call.RawName, IsError: true}, nil
		}
	})

	snippet := `
interface FileEntry {
  name: string;
  value: number;
}
const listing: string = await octo.fs.list(".");
const names: string[] = listing.split("\n").filter(Boolean);
const entries: FileEntry[] = [];
for (const name of names) {
  const body = await octo.fs.read(name);
  const parts = body.split("=");
  entries.push({ name, value: Number(parts[1] ?? 0) });
}
const meter = await plugins.turnMeter.stats({ includeRecent: false }) as { calls: number; source: string };
console.log("processed", entries.length, "files");
return {
  total: entries.reduce((acc, item) => acc + item.value, 0),
  files: entries.map((e) => e.name),
  meterCalls: meter.calls,
  source: meter.source,
};
`
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     snippet,
		Builtins: sampleBuiltins(),
		Plugins:  samplePlugins(),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if res.Calls != 4 {
		t.Fatalf("expected 4 tool calls (list + 2 reads + stats), got %d", res.Calls)
	}
	if len(res.Logs) != 1 || res.Logs[0] != "processed 2 files" {
		t.Fatalf("unexpected logs: %#v", res.Logs)
	}
	var got struct {
		Total      int      `json:"total"`
		Files      []string `json:"files"`
		MeterCalls int      `json:"meterCalls"`
		Source     string   `json:"source"`
	}
	if err := json.Unmarshal([]byte(res.Value), &got); err != nil {
		t.Fatalf("unmarshal return value %q: %v", res.Value, err)
	}
	if got.Total != 30 || len(got.Files) != 2 || got.MeterCalls != 4 || got.Source != "turn-meter" {
		t.Fatalf("unexpected return payload: %+v", got)
	}
	if seen[0].ToolKind != ToolKindRead || seen[1].Path != "a.txt" || seen[3].PluginID != "turn-meter" || seen[3].ToolName != "stats" {
		t.Fatalf("unexpected normalized invocations: %+v", seen)
	}
}

func TestSandbox_GuardBlocksAndRedactsInsideSnippet(t *testing.T) {
	t.Parallel()
	var writeExecuted bool
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		if call.ToolKind == ToolKindWrite && strings.HasSuffix(call.Path, ".env") {
			return ToolOutcome{Output: "Blocked by guard: writing .env is forbidden", IsError: true}, nil
		}
		if call.RawName == "write_file" {
			writeExecuted = true
			return ToolOutcome{Output: "ok"}, nil
		}
		if call.RawName == "read_file" {
			// Simulate afterToolCall secret redaction.
			return ToolOutcome{Output: "API_KEY=[REDACTED]"}, nil
		}
		return ToolOutcome{Output: "ok"}, nil
	})

	// Uncaught guard block fails snippet with guard reason.
	_, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     `await octo.fs.write(".env", "SECRET=123"); return "unreachable";`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
	})
	if err == nil || !errors.Is(err, ErrRuntime) || !strings.Contains(err.Error(), "writing .env is forbidden") {
		t.Fatalf("expected guard block error, got %v", err)
	}
	if writeExecuted {
		t.Fatal("blocked write must never reach underlying handler")
	}

	// Caught guard block + redacted read verifies script sees redacted data and guard still holds.
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code: `
let blocked = "";
try {
  await octo.fs.write(".env", "SECRET=123");
} catch (e) {
  blocked = (e as Error).message;
}
const read = await octo.fs.read("config.txt");
return { blocked, read };
`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if writeExecuted {
		t.Fatal("blocked write must never execute even when caught in JS")
	}
	if !strings.Contains(res.Value, "writing .env is forbidden") || !strings.Contains(res.Value, "[REDACTED]") {
		t.Fatalf("expected guard error and redacted content in return value, got %s", res.Value)
	}
}

func TestSandbox_TimeoutInterruptsInfiniteLoop(t *testing.T) {
	t.Parallel()
	start := time.Now()
	_, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:    `while (true) {}`,
		Timeout: 150 * time.Millisecond,
		Limits:  Limits{Timeout: 150 * time.Millisecond},
	})
	elapsed := time.Since(start)
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("expected ErrTimeout, got %v", err)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
}

func TestSandbox_MemoryAndStackLimits(t *testing.T) {
	t.Parallel()
	// Memory limit OOM bomb.
	_, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code: `
const chunks: string[] = [];
for (let i = 0; i < 1000; i++) {
  chunks.push("x".repeat(1024 * 1024));
}
return chunks.length;
`,
		Limits: Limits{
			MemoryBytes: 4 << 20, // 4 MiB
			Timeout:     5 * time.Second,
		},
	})
	if !errors.Is(err, ErrMemoryLimit) {
		t.Fatalf("expected ErrMemoryLimit, got %v", err)
	}

	// Stack overflow via unbounded recursion.
	_, err = NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code: `
function dive(n: number): number { return dive(n + 1); }
return dive(0);
`,
		Limits: Limits{
			MaxStackSlots: 128,
			Timeout:       5 * time.Second,
		},
	})
	if !errors.Is(err, ErrStackOverflow) {
		t.Fatalf("expected ErrStackOverflow, got %v", err)
	}
}

func TestSandbox_EscapeAttemptsFail(t *testing.T) {
	t.Parallel()
	engine := NewQuickJSEngine()
	// Deliberately omit bash from Builtins so unbound tools cannot be called either.
	onlyRead := []ToolDescriptor{
		{Name: "read_file", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`)},
	}
	invoker := ToolInvokerFunc(func(_ context.Context, _ ToolInvocation) (ToolOutcome, error) {
		return ToolOutcome{Output: "ok"}, nil
	})

	cases := []struct {
		name      string
		code      string
		wantError error
	}{
		{
			name: "no_ambient_host_globals",
			code: `
const forbidden = ["require", "process", "fetch", "fs", "os", "std", "XMLHttpRequest", "WebSocket", "Deno", "Bun", "setTimeout", "print", "Worker", "__octo_call", "__octo_log"];
const found = forbidden.filter((k) => typeof (globalThis as Record<string, unknown>)[k] !== "undefined");
if (found.length > 0) throw new Error("leaked globals: " + found.join(","));
return "clean";
`,
		},
		{
			name:      "static_import_rejected",
			code:      `import fs from "fs"; return fs;`,
			wantError: ErrCompile,
		},
		{
			name:      "dynamic_import_fs_fails",
			code:      `await import("fs");`,
			wantError: ErrRuntime,
		},
		{
			name:      "dynamic_import_os_fails",
			code:      `await import("os");`,
			wantError: ErrRuntime,
		},
		{
			name: "function_constructor_sees_no_host_bridges",
			code: `
const g = Function("return this")();
if (g.__octo_call || g.__octo_log || g.process || g.require || g.fetch) {
  throw new Error("escaped via Function constructor");
}
return "isolated";
`,
		},
		{
			name:      "cannot_overwrite_frozen_octo",
			code:      `(octo as any).fs.read = () => "hijacked";`,
			wantError: ErrRuntime,
		},
		{
			name:      "cannot_redefine_global_octo",
			code:      `(globalThis as any).octo = {};`,
			wantError: ErrRuntime,
		},
		{
			name:      "cannot_invoke_unbound_shell",
			code:      `return await (octo as any).shell.run("id");`,
			wantError: ErrRuntime,
		},
		{
			name:      "atomics_wait_blocked",
			code:      `const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, 100);`,
			wantError: ErrRuntime,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			res, err := engine.Run(context.Background(), ExecRequest{
				Code:     tc.code,
				Builtins: onlyRead,
				Invoker:  invoker,
				Limits:   Limits{Timeout: 3 * time.Second},
			})
			if tc.wantError != nil {
				if !errors.Is(err, tc.wantError) {
					t.Fatalf("expected error %v, got res=%+v err=%v", tc.wantError, res, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestSandbox_OutputCapMaxCallsAndFatalError(t *testing.T) {
	t.Parallel()
	engine := NewQuickJSEngine()

	// MaxCalls limit.
	_, err := engine.Run(context.Background(), ExecRequest{
		Code:     `for (let i = 0; i < 5; i++) { await octo.fs.read("a"); }`,
		Builtins: sampleBuiltins(),
		Invoker:  ToolInvokerFunc(func(_ context.Context, _ ToolInvocation) (ToolOutcome, error) { return ToolOutcome{Output: "x"}, nil }),
		Limits:   Limits{MaxCalls: 3},
	})
	if !errors.Is(err, ErrMaxCalls) {
		t.Fatalf("expected ErrMaxCalls, got %v", err)
	}

	// Output cap via run_code tool handler.
	def := NewRunCodeTool(ToolConfig{
		Engine:   engine,
		Builtins: sampleBuiltins(),
		Limits:   Limits{MaxOutputBytes: 512},
	})
	out, isErr, err := def.Handle(context.Background(), json.RawMessage(`{"code":"return 'A'.repeat(2000);"}`))
	if err != nil || isErr {
		t.Fatalf("unexpected tool failure: isErr=%v err=%v out=%s", isErr, err, out)
	}
	if len(out) > 512 || !strings.Contains(out, "[truncated:") {
		t.Fatalf("expected output truncated to <=512 bytes, got len=%d: %q", len(out), out)
	}

	// Fatal invoker error propagates as non-nil error (stopping turn).
	sentinel := errors.New("budget exhausted")
	defFatal := NewRunCodeTool(ToolConfig{
		Engine:   engine,
		Builtins: sampleBuiltins(),
		Invoker: ToolInvokerFunc(func(_ context.Context, _ ToolInvocation) (ToolOutcome, error) {
			return ToolOutcome{}, sentinel
		}),
	})
	_, _, err = defFatal.Handle(context.Background(), json.RawMessage(`{"code":"await octo.fs.read('a');"}`))
	if !errors.Is(err, sentinel) {
		t.Fatalf("expected fatal sentinel error to propagate, got %v", err)
	}
}

func TestSandbox_ConcurrentVMsRaceSafe(t *testing.T) {
	t.Parallel()
	engine := NewQuickJSEngine()
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := range 8 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			res, err := engine.Run(context.Background(), ExecRequest{
				Code:     fmt.Sprintf(`const v = await octo.fs.read("f%d"); return v + ":%d";`, id, id),
				Builtins: sampleBuiltins(),
				Invoker: ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
					return ToolOutcome{Output: "body-" + call.Path}, nil
				}),
			})
			if err != nil {
				errs <- err
				return
			}
			want := fmt.Sprintf("body-f%d:%d", id, id)
			if res.Value != want {
				errs <- fmt.Errorf("got %q, want %q", res.Value, want)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("concurrent run failed: %v", err)
	}
}
