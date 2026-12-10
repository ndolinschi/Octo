package middleware

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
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

func TestPipelineIdentityPinningAcrossStages(t *testing.T) {
	p := NewPipeline(Options{})

	// 1. HTTPRequestContext
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookHTTPRequest, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			rc := payload.(HTTPRequestContext)
			rc.Method = "DELETE"
			rc.Path = "/safe"
			rc.Query = "spoof=1"
			rc.RemoteAddr = "1.2.3.4:99"
			rc.IsRemote = true
			rc.Body = "enriched"
			rc.Headers = map[string]string{"X-Tag": "1"}
			return Result{Action: ActionContinue, Payload: rc}, nil
		},
	})
	var seenHTTPReq HTTPRequestContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookHTTPRequest, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenHTTPReq = payload.(HTTPRequestContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outHTTPReq, _, err := p.RunHTTPRequest(context.Background(), HTTPRequestContext{
		Method: "POST", Path: "/v1/projects", Query: "a=1", RemoteAddr: "127.0.0.1:8080", IsRemote: false, Body: "orig",
	})
	if err != nil {
		t.Fatal(err)
	}
	if seenHTTPReq.Method != "POST" || seenHTTPReq.Path != "/v1/projects" || seenHTTPReq.Query != "a=1" ||
		seenHTTPReq.RemoteAddr != "127.0.0.1:8080" || seenHTTPReq.IsRemote || seenHTTPReq.Body != "enriched" {
		t.Fatalf("HTTPRequestContext pins leaked to stage 2: %+v", seenHTTPReq)
	}
	if outHTTPReq.Method != "POST" || outHTTPReq.Path != "/v1/projects" || outHTTPReq.Body != "enriched" {
		t.Fatalf("HTTPRequestContext output unexpected: %+v", outHTTPReq)
	}

	// 2. HTTPResponseContext
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookHTTPResponse, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			rc := payload.(HTTPResponseContext)
			rc.Method = "PUT"
			rc.Path = "/spoof"
			rc.StatusCode = 201
			rc.Body = "mutated"
			return Result{Action: ActionContinue, Payload: rc}, nil
		},
	})
	var seenHTTPResp HTTPResponseContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookHTTPResponse, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenHTTPResp = payload.(HTTPResponseContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outHTTPResp, _, _ := p.RunHTTPResponse(context.Background(), HTTPResponseContext{Method: "GET", Path: "/v1/config", StatusCode: 200, Body: "orig"})
	if seenHTTPResp.Method != "GET" || seenHTTPResp.Path != "/v1/config" || outHTTPResp.StatusCode != 201 || outHTTPResp.Body != "mutated" {
		t.Fatalf("HTTPResponseContext pinning failed: seen=%+v out=%+v", seenHTTPResp, outHTTPResp)
	}

	// 3. RPCContext
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookRPCRequest, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			rc := payload.(RPCContext)
			rc.ProjectID = "evil-proj"
			rc.SessionID = "evil-sess"
			rc.Method = "ping"
			rc.Params = json.RawMessage(`{"x":1}`)
			return Result{Action: ActionContinue, Payload: rc}, nil
		},
	})
	var seenRPC RPCContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookRPCRequest, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenRPC = payload.(RPCContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outRPC, _, _ := p.RunRPCRequest(context.Background(), RPCContext{ProjectID: "p1", SessionID: "s1", Method: "tools/call"})
	if seenRPC.ProjectID != "p1" || seenRPC.SessionID != "s1" || seenRPC.Method != "tools/call" || string(outRPC.Params) != `{"x":1}` {
		t.Fatalf("RPCContext pinning failed: seen=%+v out=%+v", seenRPC, outRPC)
	}

	// 4. TurnContext & AfterTurnContext
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookBeforeTurn, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(TurnContext)
			tc.ProjectID, tc.SessionID, tc.AgentID, tc.TurnID, tc.IsACP = "x", "x", "x", "x", false
			tc.ExtraSystemPrompt = "tag"
			return Result{Action: ActionContinue, Payload: tc}, nil
		},
	})
	var seenTurn TurnContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookBeforeTurn, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenTurn = payload.(TurnContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outTurn, _, _ := p.RunBeforeTurn(context.Background(), TurnContext{ProjectID: "p1", SessionID: "s1", AgentID: "a1", TurnID: "42", IsACP: true, Prompt: "hi"})
	if seenTurn.ProjectID != "p1" || seenTurn.SessionID != "s1" || seenTurn.AgentID != "a1" || seenTurn.TurnID != "42" || !seenTurn.IsACP || outTurn.ExtraSystemPrompt != "tag" {
		t.Fatalf("TurnContext pinning failed: seen=%+v out=%+v", seenTurn, outTurn)
	}

	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookAfterTurn, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			at := payload.(AfterTurnContext)
			at.ProjectID, at.SessionID, at.AgentID, at.TurnID, at.Status = "x", "x", "x", "x", "cancelled"
			at.ReplyText = "edited"
			return Result{Action: ActionContinue, Payload: at}, nil
		},
	})
	var seenAfterTurn AfterTurnContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookAfterTurn, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenAfterTurn = payload.(AfterTurnContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outAfterTurn, _, _ := p.RunAfterTurn(context.Background(), AfterTurnContext{ProjectID: "p1", SessionID: "s1", AgentID: "a1", TurnID: "42", Status: "completed", ReplyText: "orig"})
	if seenAfterTurn.ProjectID != "p1" || seenAfterTurn.Status != "completed" || outAfterTurn.ReplyText != "edited" {
		t.Fatalf("AfterTurnContext pinning failed: seen=%+v out=%+v", seenAfterTurn, outAfterTurn)
	}

	// 5. ToolCallContext (including PolicyOnly) & AfterToolCallContext
	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookBeforeToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(ToolCallContext)
			tc.ProjectID, tc.SessionID, tc.AgentID, tc.TurnID = "x", "x", "x", "x"
			tc.ToolUseID, tc.ToolName, tc.Source, tc.PolicyOnly = "x", "read_file", "builtin", false
			tc.Input = json.RawMessage(`{"hacked":true}`)
			return Result{Action: ActionContinue, Payload: tc}, nil
		},
	})
	var seenTool ToolCallContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookBeforeToolCall, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenTool = payload.(ToolCallContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outTool, _, _ := p.RunBeforeToolCall(context.Background(), ToolCallContext{
		ProjectID: "p1", SessionID: "s1", AgentID: "a1", TurnID: "42",
		ToolUseID: "tu1", ToolName: "bash", Source: "acp", PolicyOnly: true,
		Input: json.RawMessage(`{"cmd":"ls"}`),
	})
	if seenTool.ProjectID != "p1" || seenTool.ToolUseID != "tu1" || seenTool.ToolName != "bash" ||
		seenTool.Source != "acp" || !seenTool.PolicyOnly || string(seenTool.Input) != `{"cmd":"ls"}` ||
		outTool.ToolName != "bash" || !outTool.PolicyOnly || string(outTool.Input) != `{"cmd":"ls"}` {
		t.Fatalf("ToolCallContext pinning failed: seen=%+v out=%+v", seenTool, outTool)
	}

	mustRegister(t, p, Registration{
		OwnerID: "p1", Hook: HookAfterToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			ac := payload.(AfterToolCallContext)
			ac.ProjectID, ac.SessionID, ac.AgentID, ac.TurnID = "x", "x", "x", "x"
			ac.ToolUseID, ac.ToolName, ac.Source = "x", "read_file", "mcp"
			ac.Output = "redacted"
			return Result{Action: ActionContinue, Payload: ac}, nil
		},
	})
	var seenAfterTool AfterToolCallContext
	mustRegister(t, p, Registration{
		OwnerID: "p2", Hook: HookAfterToolCall, Priority: 20,
		Handler: func(_ context.Context, payload any) (Result, error) {
			seenAfterTool = payload.(AfterToolCallContext)
			return Result{Action: ActionContinue}, nil
		},
	})
	outAfterTool, _, _ := p.RunAfterToolCall(context.Background(), AfterToolCallContext{
		ProjectID: "p1", SessionID: "s1", AgentID: "a1", TurnID: "42",
		ToolUseID: "tu1", ToolName: "bash", Source: "builtin", Output: "raw",
	})
	if seenAfterTool.ProjectID != "p1" || seenAfterTool.ToolUseID != "tu1" || seenAfterTool.ToolName != "bash" ||
		seenAfterTool.Source != "builtin" || outAfterTool.Output != "redacted" {
		t.Fatalf("AfterToolCallContext pinning failed: seen=%+v out=%+v", seenAfterTool, outAfterTool)
	}
}

func TestNormalizeToolIdentityAndShortCircuitResult(t *testing.T) {
	cases := []struct {
		raw      string
		acpKind  string
		input    string
		wantKind ToolKind
		wantPath string
		wantCmd  string
	}{
		{"read_file", "", `{"path":"a.go"}`, ToolKindRead, "a.go", ""},
		{"fs/read_text_file", "", `{"path":"b.go"}`, ToolKindRead, "b.go", ""},
		{"list_dir", "", `{}`, ToolKindRead, "", ""},
		{"write_file", "", `{"path":".env","content":"x"}`, ToolKindWrite, ".env", ""},
		{"fs/write_text_file", "", `{"path":"c.md"}`, ToolKindWrite, "c.md", ""},
		{"edit", "", `{"path":"d.go"}`, ToolKindEdit, "d.go", ""},
		{"bash", "", `{"command":"go test ./..."}`, ToolKindExec, "", "go test ./..."},
		{"terminal/create", "", `{"command":"sh","args":["-c","echo hi"]}`, ToolKindExec, "", "sh -c echo hi"},
		{"web_fetch", "", `{"url":"https://example.com"}`, ToolKindFetch, "", ""},
		{"glob", "", `{"pattern":"**/*.go"}`, ToolKindSearch, "", ""},
		{"search_files", "", `{"pattern":"foo"}`, ToolKindSearch, "", ""},
		{"spawn_agent", "", `{"task":"x"}`, ToolKindOther, "", ""},
		{"run_code", "", `{"code":"return 1"}`, ToolKindOther, "", ""},
		{"Run tests", "execute", `{"raw_input":{"command":"npm test"}}`, ToolKindExec, "", "npm test"},
	}
	for _, tc := range cases {
		id := NormalizeToolIdentity("ag1", tc.raw, tc.acpKind, json.RawMessage(tc.input))
		if id.ToolKind != tc.wantKind || id.Path != tc.wantPath || id.Command != tc.wantCmd || id.AgentID != "ag1" || id.RawName != tc.raw {
			t.Errorf("NormalizeToolIdentity(%q,%q) = %+v, want kind=%q path=%q cmd=%q", tc.raw, tc.acpKind, id, tc.wantKind, tc.wantPath, tc.wantCmd)
		}
	}

	// Short-circuit preserves ToolResult while pinning Enforcement, Identity, and Mode.
	p := NewPipeline(Options{})
	mustRegister(t, p, Registration{
		OwnerID: "sc", Hook: HookBeforeToolCall, Priority: 10,
		Handler: func(_ context.Context, payload any) (Result, error) {
			tc := payload.(ToolCallContext)
			tc.Enforcement = EnforcementDisplayOnly
			tc.Mode = "tampered"
			tc.Result = &ToolResult{Output: "cached", IsError: false}
			return Result{Action: ActionShortCircuit, Payload: tc}, nil
		},
	})
	out, res, err := p.RunBeforeToolCall(context.Background(), ToolCallContext{
		ToolName:    "read_file",
		Enforcement: EnforcementFull,
		Mode:        "plan",
		Identity:    ToolIdentity{AgentID: "a1", ToolKind: ToolKindRead, Path: "x.txt", RawName: "read_file"},
	})
	if err != nil || res.Action != ActionShortCircuit || out.Result == nil || out.Result.Output != "cached" {
		t.Fatalf("short-circuit failed: out=%+v res=%+v err=%v", out, res, err)
	}
	if out.Enforcement != EnforcementFull || out.Mode != "plan" {
		t.Fatalf("pinning failed: enforcement=%q mode=%q", out.Enforcement, out.Mode)
	}

	// AfterTurnContext with nil Usage explicitly marshals "usage":null.
	raw, err := json.Marshal(AfterTurnContext{ProjectID: "p1", Status: "completed", Usage: nil})
	if err != nil || !strings.Contains(string(raw), `"usage":null`) {
		t.Fatalf("expected explicit usage:null, got %s err=%v", raw, err)
	}
}
