package middleware

import (
	"context"
	"encoding/json"
	"testing"
)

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
