package mcp_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/mcp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

func TestServerMiddlewareRPCHooks(t *testing.T) {
	pipe := middleware.NewPipeline(middleware.Options{})
	var seenParams []string
	var respMethods []string

	if err := pipe.Register(middleware.Registration{
		OwnerID:  "ext-rpc",
		Hook:     middleware.HookRPCRequest,
		Priority: 50,
		FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.RPCContext)
			seenParams = append(seenParams, rc.Method+":"+string(rc.Params))
			if rc.Method == "blocked/method" {
				return middleware.Result{Action: middleware.ActionAbort, Reason: "blocked rpc"}, nil
			}
			if rc.Method == "ping" && strings.Contains(string(rc.Params), `"fast":true`) {
				return middleware.Result{
					Action: middleware.ActionShortCircuit,
					Payload: middleware.RPCContext{
						Method: rc.Method,
						Result: json.RawMessage(`{"short":true}`),
					},
				}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := pipe.Register(middleware.Registration{
		OwnerID:  "ext-rpc",
		Hook:     middleware.HookRPCResponse,
		Priority: 50,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.RPCContext)
			respMethods = append(respMethods, rc.Method)
			if rc.Method == "tools/call" {
				return middleware.Result{
					Action: middleware.ActionContinue,
					Payload: middleware.RPCContext{
						Method: rc.Method,
						Result: json.RawMessage(`{"content":[{"type":"text","text":"rewritten"}],"isError":false}`),
					},
				}, nil
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	tokens := mcp.NewTokens()
	b := &backend{}
	srv := httptest.NewServer(mcp.NewServer(tokens, b, "1.0", mcp.WithMiddleware(pipe)))
	t.Cleanup(srv.Close)

	tok := tokens.Issue(mcp.Binding{ProjectID: "p1", SessionID: "s1", AgentID: "a1"})
	url := srv.URL + mcp.Path("p1")

	// 1. Short-circuit ping.
	code, body := post(t, url, tok, `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"fast":true}}`)
	if code != 200 || !strings.Contains(body, `"short":true`) {
		t.Fatalf("short-circuit = %d %s", code, body)
	}

	// 2. Abort blocked/method.
	code, body = post(t, url, tok, `{"jsonrpc":"2.0","id":2,"method":"blocked/method","params":{}}`)
	if code != 200 || !strings.Contains(body, `"blocked rpc"`) {
		t.Fatalf("abort = %d %s", code, body)
	}

	// 3. Response rewrite on tools/call.
	code, body = post(t, url, tok, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{}}}`)
	if code != 200 || !strings.Contains(body, `"rewritten"`) {
		t.Fatalf("response rewrite = %d %s", code, body)
	}

	// 4. Bearer token never appears in middleware payloads.
	for _, s := range seenParams {
		if strings.Contains(s, tok) {
			t.Fatalf("bearer token leaked into rpc.request middleware: %s", s)
		}
	}
	if len(respMethods) != 1 || respMethods[0] != "tools/call" {
		t.Fatalf("respMethods = %v", respMethods)
	}
}

func TestServerMiddlewareRPCResponseAbort(t *testing.T) {
	pipe := middleware.NewPipeline(middleware.Options{})
	if err := pipe.Register(middleware.Registration{
		OwnerID: "resp-abort", Hook: middleware.HookRPCResponse, Priority: 10, FailMode: middleware.FailClosed,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			rc := payload.(middleware.RPCContext)
			switch rc.Method {
			case "ping":
				return middleware.Result{Action: middleware.ActionAbort, Reason: "response policy denied"}, nil
			case "tools/list":
				return middleware.Result{Action: middleware.ActionAbort}, nil
			case "tools/call":
				return middleware.Result{}, context.DeadlineExceeded
			}
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	tokens := mcp.NewTokens()
	srv := httptest.NewServer(mcp.NewServer(tokens, &backend{}, "1.0", mcp.WithMiddleware(pipe)))
	t.Cleanup(srv.Close)

	tok := tokens.Issue(mcp.Binding{ProjectID: "p1", SessionID: "s1", AgentID: "a1"})
	url := srv.URL + mcp.Path("p1")

	cases := []struct {
		name    string
		req     string
		wantMsg string
	}{
		{
			name:    "abort with reason",
			req:     `{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}`,
			wantMsg: "response policy denied",
		},
		{
			name:    "abort without reason",
			req:     `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
			wantMsg: "blocked by middleware",
		},
		{
			name:    "fail-closed error",
			req:     `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{}}}`,
			wantMsg: context.DeadlineExceeded.Error(),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			code, body := post(t, url, tok, tc.req)
			if code != 200 {
				t.Fatalf("status = %d, want 200: %s", code, body)
			}
			var decoded struct {
				Result json.RawMessage `json:"result"`
				Error  *struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal([]byte(body), &decoded); err != nil {
				t.Fatalf("invalid json %s: %v", body, err)
			}
			if len(decoded.Result) != 0 {
				t.Fatalf("expected no result on abort, got %s", decoded.Result)
			}
			if decoded.Error == nil || decoded.Error.Code != -32001 || decoded.Error.Message != tc.wantMsg {
				t.Fatalf("error = %+v, want code=-32001 message=%q (body=%s)", decoded.Error, tc.wantMsg, body)
			}
		})
	}
}
