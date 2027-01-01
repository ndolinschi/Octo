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

func TestSandbox_BootstrapInterruptIsTimeout(t *testing.T) {
	t.Parallel()
	// Already over when the sandbox starts: a fast machine finishes the script within any real timeout.
	const timeout = time.Nanosecond
	_, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:    `return 1;`,
		Timeout: timeout,
		Limits:  Limits{Timeout: timeout},
	})
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("expected ErrTimeout, got %v", err)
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
	text := RunCodeResultText(out)
	if len(text) > 512 || !strings.Contains(text, "[truncated:") {
		t.Fatalf("expected output truncated to <=512 bytes, got len=%d: %q", len(text), text)
	}
	if _, ok := ParseRunCodeToolResult(out); !ok {
		t.Fatalf("expected JSON tool result, got %q", out)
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
