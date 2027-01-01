package codemode

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func runSnippet(t *testing.T, code string, invoker ToolInvoker, lim Limits) ExecResult {
	t.Helper()
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     code,
		Builtins: sampleBuiltins(),
		Plugins:  samplePlugins(),
		Invoker:  invoker,
		Limits:   lim,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	return res
}

func TestAuditLog_IntegrationSuccessfulCalls(t *testing.T) {
	t.Parallel()
	res := runSnippet(t, `
const a = await octo.fs.read("a.txt");
const b = await plugins.turnMeter.stats({});
return { a, b };
`, ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		switch call.RawName {
		case "read_file":
			return ToolOutcome{Output: "body", DurationMs: 2}, nil
		case "plugin:turn-meter:stats":
			return ToolOutcome{Output: `{"calls":1}`, IsJSON: true, DurationMs: 4}, nil
		default:
			return ToolOutcome{Output: "ok"}, nil
		}
	}), Limits{})

	if res.APICallLog.Total != 2 {
		t.Fatalf("total=%d entries=%+v", res.APICallLog.Total, res.APICallLog.Entries)
	}
	methods := []string{res.APICallLog.Entries[0].Method, res.APICallLog.Entries[1].Method}
	if !strings.Contains(methods[0]+methods[1], "octo.fs.read") || !strings.Contains(methods[0]+methods[1], "plugins.") {
		t.Fatalf("methods: %v", methods)
	}
	payload := FormatRunCodeToolResult(res, DefaultMaxOutputBytes)
	parsed, ok := ParseRunCodeToolResult(payload)
	if !ok || parsed.APICallLog.Total != 2 {
		t.Fatalf("formatted payload missing log: ok=%v", ok)
	}
}

func TestAuditLog_IntegrationBlockedAndError(t *testing.T) {
	t.Parallel()
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		if call.RawName == "write_file" {
			return ToolOutcome{
				IsError:     true,
				Blocked:     true,
				BlockReason: "Blocked by mode policy (write).",
			}, nil
		}
		return ToolOutcome{IsError: true, Output: "missing"}, nil
	})

	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code: `
let blocked = "";
try { await octo.fs.write("x","y"); } catch (e) { blocked = (e as Error).message; }
let missing = "";
try { await octo.fs.read("nope"); } catch (e) { missing = (e as Error).message; }
return { blocked, missing };
`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if len(res.APICallLog.Entries) != 2 {
		t.Fatalf("entries=%+v", res.APICallLog.Entries)
	}
	if res.APICallLog.Entries[0].Outcome != CallOutcomeBlocked {
		t.Fatalf("blocked outcome=%s", res.APICallLog.Entries[0].Outcome)
	}
	if res.APICallLog.Entries[1].Outcome != CallOutcomeError {
		t.Fatalf("error outcome=%s", res.APICallLog.Entries[1].Outcome)
	}
}

func TestAuditLog_IntegrationTimeoutInFlight(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	invoker := ToolInvokerFunc(func(callCtx context.Context, call ToolInvocation) (ToolOutcome, error) {
		if call.RawName == "read_file" {
			close(started)
			<-callCtx.Done()
			return ToolOutcome{}, callCtx.Err()
		}
		return ToolOutcome{Output: "ok"}, nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type runOut struct {
		res ExecResult
		err error
	}
	done := make(chan runOut, 1)
	go func() {
		res, err := NewQuickJSEngine().Run(ctx, ExecRequest{
			Code:     `return await octo.fs.read("slow.txt");`,
			Builtins: sampleBuiltins(),
			Invoker:  invoker,
			Timeout:  500 * time.Millisecond,
			Limits:   Limits{Timeout: 500 * time.Millisecond},
		})
		done <- runOut{res, err}
	}()
	<-started
	cancel()
	select {
	case out := <-done:
		res := out.res
		if len(res.APICallLog.Entries) == 0 {
			t.Fatalf("expected audit entry after cancel, err=%v", out.err)
		}
		last := res.APICallLog.Entries[len(res.APICallLog.Entries)-1]
		if last.Outcome != CallOutcomeInFlight && last.Outcome != CallOutcomeCancelled && last.Outcome != CallOutcomeError {
			t.Fatalf("outcome=%s reason=%s", last.Outcome, last.Reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timeout")
	}
}

func TestAuditLog_MaxCallsRecorded(t *testing.T) {
	t.Parallel()
	invoker := ToolInvokerFunc(func(_ context.Context, _ ToolInvocation) (ToolOutcome, error) {
		return ToolOutcome{Output: "ok"}, nil
	})
	lim := Limits{MaxCalls: 1, Timeout: 2 * time.Second}
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     `await octo.fs.read("a"); await octo.fs.read("b");`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
		Limits:   lim,
	})
	if err == nil || !errors.Is(err, ErrMaxCalls) {
		t.Fatalf("expected max calls, got %v", err)
	}
	if res.APICallLog.Total < 2 {
		t.Fatalf("expected both call attempts in audit log, got %+v", res.APICallLog)
	}
}
