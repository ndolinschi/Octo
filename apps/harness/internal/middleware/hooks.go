// Package middleware implements the interceptor hook pipeline for HTTP, RPC,
// agent turns, and tool calls.
package middleware

import "encoding/json"

// Hook identifiers supported by the middleware pipeline.
const (
	HookHTTPRequest    = "http.request"
	HookHTTPResponse   = "http.response"
	HookRPCRequest     = "rpc.request"
	HookRPCResponse    = "rpc.response"
	HookBeforeTurn     = "harness.beforeTurn"
	HookAfterTurn      = "harness.afterTurn"
	HookBeforeToolCall = "harness.beforeToolCall"
	HookAfterToolCall  = "harness.afterToolCall"
)

var validHooks = map[string]bool{
	HookHTTPRequest:    true,
	HookHTTPResponse:   true,
	HookRPCRequest:     true,
	HookRPCResponse:    true,
	HookBeforeTurn:     true,
	HookAfterTurn:      true,
	HookBeforeToolCall: true,
	HookAfterToolCall:  true,
}

// ValidHook reports whether hook is one of the supported middleware hook names.
func ValidHook(hook string) bool {
	return validHooks[hook]
}

// Action is the decision returned by a middleware handler.
type Action string

const (
	ActionContinue     Action = "continue"
	ActionShortCircuit Action = "short_circuit"
	ActionAbort        Action = "abort"
)

// FailMode controls whether errors, panics, or timeouts skip the handler (open)
// or abort the pipeline (closed).
type FailMode string

const (
	FailOpen   FailMode = "open"
	FailClosed FailMode = "closed"
)

// Result is the outcome of a single handler or full pipeline execution.
type Result struct {
	Action   Action              `json:"action"`
	Payload  any                 `json:"payload,omitempty"`
	Response *HTTPResponseResult `json:"response,omitempty"`
	Reason   string              `json:"reason,omitempty"`
}

// HTTPRequestContext is the payload for HookHTTPRequest.
type HTTPRequestContext struct {
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	Query      string            `json:"query,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       string            `json:"body,omitempty"`
	RemoteAddr string            `json:"remoteAddr,omitempty"`
	IsRemote   bool              `json:"isRemote,omitempty"`
}

// HTTPResponseResult is an inline HTTP response produced when a handler
// short-circuits HookHTTPRequest.
type HTTPResponseResult struct {
	StatusCode int               `json:"statusCode"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       string            `json:"body,omitempty"`
}

// HTTPResponseContext is the payload for HookHTTPResponse.
type HTTPResponseContext struct {
	Method     string            `json:"method"`
	Path       string            `json:"path"`
	StatusCode int               `json:"statusCode"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       string            `json:"body,omitempty"`
}

// RPCContext is the payload for HookRPCRequest and HookRPCResponse.
type RPCContext struct {
	ProjectID string          `json:"projectId,omitempty"`
	SessionID string          `json:"sessionId,omitempty"`
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     string          `json:"error,omitempty"`
}

// TurnContext is the payload for HookBeforeTurn.
type TurnContext struct {
	ProjectID          string         `json:"projectId,omitempty"`
	SessionID          string         `json:"sessionId,omitempty"`
	AgentID            string         `json:"agentId,omitempty"`
	TurnID             string         `json:"turnId,omitempty"`
	IsACP              bool           `json:"isAcp,omitempty"`
	Model              string         `json:"model,omitempty"`
	Mode               string         `json:"mode,omitempty"`
	Prompt             string         `json:"prompt,omitempty"`
	ExtraSystemPrompt  string         `json:"extraSystemPrompt,omitempty"`
	ExtraContextBlocks []string       `json:"extraContextBlocks,omitempty"`
	Metadata           map[string]any `json:"metadata,omitempty"`
	SyntheticReply     string         `json:"syntheticReply,omitempty"`
	AbortReason        string         `json:"abortReason,omitempty"`
}

// AfterTurnContext is the payload for HookAfterTurn.
type AfterTurnContext struct {
	ProjectID  string         `json:"projectId,omitempty"`
	SessionID  string         `json:"sessionId,omitempty"`
	AgentID    string         `json:"agentId,omitempty"`
	TurnID     string         `json:"turnId,omitempty"`
	Status     string         `json:"status,omitempty"`
	ReplyText  string         `json:"replyText,omitempty"`
	Error      string         `json:"error,omitempty"`
	Notice     string         `json:"notice,omitempty"`
	Usage      any            `json:"usage,omitempty"`
	DurationMs int64          `json:"durationMs,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
}

// ToolCallContext is the payload for HookBeforeToolCall.
type ToolCallContext struct {
	ProjectID  string          `json:"projectId,omitempty"`
	SessionID  string          `json:"sessionId,omitempty"`
	AgentID    string          `json:"agentId,omitempty"`
	TurnID     string          `json:"turnId,omitempty"`
	ToolUseID  string          `json:"toolUseId,omitempty"`
	ToolName   string          `json:"toolName"`
	Input      json.RawMessage `json:"input,omitempty"`
	Source     string          `json:"source,omitempty"` // "builtin" | "mcp" | "acp"
	PolicyOnly bool            `json:"policyOnly,omitempty"`
	DenyReason string          `json:"denyReason,omitempty"`
}

// AfterToolCallContext is the payload for HookAfterToolCall.
type AfterToolCallContext struct {
	ProjectID  string          `json:"projectId,omitempty"`
	SessionID  string          `json:"sessionId,omitempty"`
	AgentID    string          `json:"agentId,omitempty"`
	TurnID     string          `json:"turnId,omitempty"`
	ToolUseID  string          `json:"toolUseId,omitempty"`
	ToolName   string          `json:"toolName"`
	Input      json.RawMessage `json:"input,omitempty"`
	Output     string          `json:"output,omitempty"`
	IsError    bool            `json:"isError,omitempty"`
	DurationMs int64           `json:"durationMs,omitempty"`
	Source     string          `json:"source,omitempty"`
}
