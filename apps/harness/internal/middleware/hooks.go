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

// Enforcement describes how strongly middleware hooks apply to a tool invocation.
type Enforcement string

const (
	// EnforcementFull indicates Octo mediates the tool execution (built-in loop,
	// MCP, ACP fs/*, ACP terminal/*, ACP session/request_permission, Code Mode).
	EnforcementFull Enforcement = "full"
	// EnforcementDisplayOnly indicates an external ACP agent executed the tool
	// internally and reported it via tool_call/tool_call_update; afterToolCall
	// output mutations affect display and persisted transcript only.
	EnforcementDisplayOnly Enforcement = "display-only"
)

// ToolKind is the canonical, agent-agnostic category of a tool call.
type ToolKind string

const (
	ToolKindRead   ToolKind = "read"
	ToolKindWrite  ToolKind = "write"
	ToolKindEdit   ToolKind = "edit"
	ToolKindExec   ToolKind = "exec"
	ToolKindFetch  ToolKind = "fetch"
	ToolKindSearch ToolKind = "search"
	ToolKindOther  ToolKind = "other"
)

// ValidToolKind reports whether k is one of the 7 canonical tool kinds.
func ValidToolKind(k ToolKind) bool {
	switch k {
	case ToolKindRead, ToolKindWrite, ToolKindEdit, ToolKindExec, ToolKindFetch, ToolKindSearch, ToolKindOther:
		return true
	default:
		return false
	}
}

// ToolIdentity normalizes tool identity across built-in, MCP, ACP, and Code Mode.
type ToolIdentity struct {
	AgentID  string   `json:"agentId"`
	ToolKind ToolKind `json:"toolKind"`
	Path     string   `json:"path,omitempty"`
	Command  string   `json:"command,omitempty"`
	RawName  string   `json:"rawName"`
}

// ToolResult holds a synthetic tool response when HookBeforeToolCall short-circuits.
type ToolResult struct {
	Output  string `json:"output"`
	IsError bool   `json:"isError,omitempty"`
}

// TurnUsage holds token and cost totals reported for a turn.
// Nil on AfterTurnContext when an ACP agent reported no usage (marshals as null).
type TurnUsage struct {
	InputTokens      int64    `json:"inputTokens"`
	OutputTokens     int64    `json:"outputTokens"`
	CacheReadTokens  int64    `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int64    `json:"cacheWriteTokens,omitempty"`
	CostUSD          *float64 `json:"costUsd,omitempty"`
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
	Usage      *TurnUsage     `json:"usage"`
	DurationMs int64          `json:"durationMs,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
}

// ToolCallContext is the payload for HookBeforeToolCall.
type ToolCallContext struct {
	ProjectID   string          `json:"projectId,omitempty"`
	SessionID   string          `json:"sessionId,omitempty"`
	AgentID     string          `json:"agentId,omitempty"`
	TurnID      string          `json:"turnId,omitempty"`
	ToolUseID   string          `json:"toolUseId,omitempty"`
	ToolName    string          `json:"toolName"`
	Input       json.RawMessage `json:"input,omitempty"`
	Source      string          `json:"source,omitempty"` // "builtin" | "mcp" | "acp" | "acp_fs" | "acp_terminal" | "codemode"
	PolicyOnly  bool            `json:"policyOnly,omitempty"`
	Enforcement Enforcement     `json:"enforcement,omitempty"`
	Identity    ToolIdentity    `json:"identity"`
	Mode        string          `json:"mode,omitempty"`
	DenyReason  string          `json:"denyReason,omitempty"`
	Result      *ToolResult     `json:"result,omitempty"`
}

// AfterToolCallContext is the payload for HookAfterToolCall.
type AfterToolCallContext struct {
	ProjectID   string          `json:"projectId,omitempty"`
	SessionID   string          `json:"sessionId,omitempty"`
	AgentID     string          `json:"agentId,omitempty"`
	TurnID      string          `json:"turnId,omitempty"`
	ToolUseID   string          `json:"toolUseId,omitempty"`
	ToolName    string          `json:"toolName"`
	Input       json.RawMessage `json:"input,omitempty"`
	Output      string          `json:"output,omitempty"`
	IsError     bool            `json:"isError,omitempty"`
	DurationMs  int64           `json:"durationMs,omitempty"`
	Source      string          `json:"source,omitempty"`
	Enforcement Enforcement     `json:"enforcement,omitempty"`
	Identity    ToolIdentity    `json:"identity"`
	Mode        string          `json:"mode,omitempty"`
}
