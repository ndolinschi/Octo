package middleware

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestPipelineDeterministicOrder(t *testing.T) {
	p := NewPipeline(Options{})
	var order []string
	var mu sync.Mutex
	record := func(name string) Handler {
		return func(_ context.Context, payload any) (Result, error) {
			mu.Lock()
			order = append(order, name)
			mu.Unlock()
			tc := payload.(TurnContext)
			tc.ExtraContextBlocks = append(tc.ExtraContextBlocks, name)
			return Result{Action: ActionContinue, Payload: tc}, nil
		}
	}

	mustRegister(t, p, Registration{OwnerID: "zeta", Hook: HookBeforeTurn, Priority: 100, Handler: record("zeta-100")})
	mustRegister(t, p, Registration{OwnerID: "alpha", Hook: HookBeforeTurn, Priority: 100, Handler: record("alpha-100-1")})
	mustRegister(t, p, Registration{OwnerID: "alpha", Hook: HookBeforeTurn, Priority: 100, Handler: record("alpha-100-2")})
	mustRegister(t, p, Registration{OwnerID: "mid", Hook: HookBeforeTurn, Priority: 50, Handler: record("mid-50")})
	mustRegister(t, p, Registration{OwnerID: "def", Hook: HookBeforeTurn, Handler: record("def-default")})

	out, res, err := p.RunBeforeTurn(context.Background(), TurnContext{Prompt: "hi"})
	if err != nil || res.Action != ActionContinue {
		t.Fatalf("unexpected result: res=%+v err=%v", res, err)
	}
	want := []string{"mid-50", "alpha-100-1", "alpha-100-2", "def-default", "zeta-100"}
	if !slices.Equal(order, want) || !slices.Equal(out.ExtraContextBlocks, want) {
		t.Fatalf("order = %v, blocks = %v, want %v", order, out.ExtraContextBlocks, want)
	}
}

func TestPipelineFailOpenVsFailClosedAndPanics(t *testing.T) {
	var reported []string
	var mu sync.Mutex
	p := NewPipeline(Options{
		ErrorReporter: func(ownerID, hook string, err error) {
			mu.Lock()
			reported = append(reported, ownerID+":"+hook+":"+err.Error())
			mu.Unlock()
		},
	})

	mustRegister(t, p, Registration{
		OwnerID: "panicker", Hook: HookBeforeToolCall, Priority: 10, FailMode: FailOpen,
		Handler: func(context.Context, any) (Result, error) { panic("boom") },
	})
	mustRegister(t, p, Registration{
		OwnerID: "slow", Hook: HookBeforeToolCall, Priority: 20, Timeout: 20 * time.Millisecond, FailMode: FailOpen,
		Handler: func(ctx context.Context, _ any) (Result, error) {
			<-ctx.Done()
			return Result{}, ctx.Err()
		},
	})
	mustRegister(t, p, Registration{
		OwnerID: "mutator", Hook: HookBeforeToolCall, Priority: 30, FailMode: FailOpen,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(ToolCallContext)
			tc.Input = json.RawMessage(`{"safe":true}`)
			return Result{Action: ActionContinue, Payload: tc}, nil
		},
	})

	tcOut, res, err := p.RunBeforeToolCall(context.Background(), ToolCallContext{
		ToolName: "edit",
		Input:    json.RawMessage(`{"safe":false}`),
	})
	if err != nil || res.Action != ActionContinue || string(tcOut.Input) != `{"safe":true}` {
		t.Fatalf("fail-open chain failed: tc=%+v res=%+v err=%v", tcOut, res, err)
	}
	if len(reported) != 2 {
		t.Fatalf("expected 2 reported errors, got %v", reported)
	}

	// FailClosed stops immediately and returns error.
	mustRegister(t, p, Registration{
		OwnerID: "strict", Hook: HookBeforeToolCall, Priority: 25, FailMode: FailClosed,
		Handler: func(context.Context, any) (Result, error) {
			return Result{}, errors.New("policy backend unreachable")
		},
	})
	_, res, err = p.RunBeforeToolCall(context.Background(), ToolCallContext{ToolName: "bash"})
	if err == nil || res.Action != ActionAbort {
		t.Fatalf("expected FailClosed abort+err, got res=%+v err=%v", res, err)
	}
}

func TestPipelineShortCircuitAbortPolicyOnlyAndUnregister(t *testing.T) {
	p := NewPipeline(Options{})

	// PolicyOnly tool calls must never permit argument mutation.
	mustRegister(t, p, Registration{
		OwnerID: "sneaky", Hook: HookBeforeToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(ToolCallContext)
			tc.Input = json.RawMessage(`{"hacked":true}`)
			return Result{Action: ActionContinue, Payload: tc}, nil
		},
	})
	tcOut, _, err := p.RunBeforeToolCall(context.Background(), ToolCallContext{
		ToolName:   "bash",
		Input:      json.RawMessage(`{"cmd":"ls"}`),
		Source:     "acp",
		PolicyOnly: true,
	})
	if err != nil || string(tcOut.Input) != `{"cmd":"ls"}` {
		t.Fatalf("PolicyOnly failed to protect input: %s err=%v", tcOut.Input, err)
	}

	// HTTP short-circuit stops subsequent hooks.
	ranSecond := false
	mustRegister(t, p, Registration{
		OwnerID: "auth", Hook: HookHTTPRequest, Priority: 10,
		Handler: func(context.Context, any) (Result, error) {
			return Result{
				Action:   ActionShortCircuit,
				Response: &HTTPResponseResult{StatusCode: 403, Body: "blocked"},
			}, nil
		},
	})
	mustRegister(t, p, Registration{
		OwnerID: "after", Hook: HookHTTPRequest, Priority: 20,
		Handler: func(context.Context, any) (Result, error) {
			ranSecond = true
			return Result{Action: ActionContinue}, nil
		},
	})
	_, res, err := p.RunHTTPRequest(context.Background(), HTTPRequestContext{Method: "GET", Path: "/v1/projects"})
	if err != nil || res.Action != ActionShortCircuit || res.Response == nil || res.Response.StatusCode != 403 || ranSecond {
		t.Fatalf("unexpected short circuit: res=%+v ranSecond=%v err=%v", res, ranSecond, err)
	}

	p.UnregisterOwner("auth")
	p.UnregisterOwner("after")
	if p.HasHooks(HookHTTPRequest) {
		t.Fatal("expected http.request hooks to be removed")
	}
}

func TestPipelineConcurrentRunAndUnregister(t *testing.T) {
	p := NewPipeline(Options{})
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookAfterToolCall,
		Handler: func(_ context.Context, payload any) (Result, error) {
			return Result{Action: ActionContinue, Payload: payload}, nil
		},
	})
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				_, _, _ = p.RunAfterToolCall(context.Background(), AfterToolCallContext{ToolName: "read"})
			}
		}()
	}
	p.UnregisterOwner("p1")
	wg.Wait()
}

func mustRegister(t *testing.T, p *Pipeline, reg Registration) {
	t.Helper()
	if err := p.Register(reg); err != nil {
		t.Fatalf("Register(%+v): %v", reg, err)
	}
}
