// Package codemode runs model-authored TypeScript/JavaScript snippets inside a
// capability-isolated QuickJS sandbox with hard memory, stack, CPU/wall-time,
// call-count, and output caps. Every binding call (built-in octo.* or enabled
// plugin plugins.*) passes through a ToolInvoker so harness guards, mode/mod
// policies, approvals, and secret redaction apply identically inside code.
package codemode

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

// ToolRunCode is the tool name exposed to both the built-in agent loop and MCP.
const ToolRunCode = "run_code"

// ToolKind matches the harness normalized tool-call pipeline categories.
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

// Sandbox resource limits.
const (
	DefaultTimeout        = 30 * time.Second
	MaxTimeout            = 2 * time.Minute
	DefaultMemoryBytes    = 32 << 20 // 32 MiB
	DefaultMaxStackSlots  = 1024
	DefaultMaxCalls       = 50
	DefaultMaxSourceBytes = 64 << 10 // 64 KiB
	DefaultMaxOutputBytes = tools.DefaultMaxResultBytes
	DefaultMaxLogEntries  = 500
)

// Sandbox execution errors returned to the model as tool-level error results.
var (
	ErrTimeout        = errors.New("codemode: execution timed out")
	ErrMemoryLimit    = errors.New("codemode: memory limit exceeded")
	ErrStackOverflow  = errors.New("codemode: stack overflow")
	ErrMaxCalls       = errors.New("codemode: tool call limit exceeded")
	ErrSourceTooLarge = errors.New("codemode: snippet exceeds source size limit")
	ErrCompile        = errors.New("codemode: TypeScript/JavaScript compile error")
	ErrRuntime        = errors.New("codemode: runtime error")
)

// ToolDescriptor describes one built-in, session-extension, or remote tool
// available inside the sandbox.
type ToolDescriptor struct {
	Name        string
	Description string
	InputSchema json.RawMessage
}

// PluginTool describes one tool declared by an enabled runtime plugin.
type PluginTool struct {
	PluginID     string
	ToolName     string
	Description  string
	InputSchema  json.RawMessage
	OutputSchema json.RawMessage
	ReadOnly     bool
}

// ToolInvocation is one logical tool call issued from inside a sandbox snippet.
type ToolInvocation struct {
	RawName  string          // e.g. "read_file", "bash", or "plugin:<pluginId>:<toolName>"
	ToolKind ToolKind        // normalized kind
	Path     string          // target path when applicable
	Command  string          // shell command when applicable
	PluginID string          // non-empty for plugin tools
	ToolName string          // plugin tool name when PluginID != ""
	Input    json.RawMessage // JSON object arguments
	Source   string          // "codemode"
}

// ToolOutcome is the post-pipeline result of one sandbox binding call.
type ToolOutcome struct {
	Output      string // redacted / afterToolCall-processed payload
	IsJSON      bool   // parse Output as JSON into a JS value when true
	IsError     bool   // true on guard block or tool-level error (rejects JS Promise)
	Blocked     bool   // policy / hook abort (distinct from generic tool errors)
	Aborted     bool   // alias for Blocked when surfaced from middleware
	BlockReason string
	DurationMs  int64
}

// ToolInvoker routes every binding call through the harness's normalized
// tool-call pipeline (mode/mod policy, beforeToolCall, approvals, handler,
// redaction, afterToolCall, event bus). A non-nil error signals a fatal turn
// error (such as cancellation or budget exhaustion) that aborts execution.
type ToolInvoker interface {
	Invoke(ctx context.Context, call ToolInvocation) (ToolOutcome, error)
}

// ToolInvokerFunc adapts a plain function to ToolInvoker.
type ToolInvokerFunc func(ctx context.Context, call ToolInvocation) (ToolOutcome, error)

// Invoke implements ToolInvoker.
func (f ToolInvokerFunc) Invoke(ctx context.Context, call ToolInvocation) (ToolOutcome, error) {
	return f(ctx, call)
}

// Limits configures hard resource caps for one sandbox execution.
// Zero fields fall back to package defaults.
type Limits struct {
	Timeout               time.Duration
	MaxTimeout            time.Duration
	MemoryBytes           uintptr
	MaxStackSlots         uintptr
	MaxCalls              int
	MaxSourceBytes        int
	MaxOutputBytes        int
	MaxLogEntries         int
	AuditLogHead          int
	AuditLogTail          int
	AuditArgsPreviewBytes int
}

// Resolved returns l with unset fields replaced by safe defaults.
func (l Limits) Resolved() Limits {
	if l.Timeout <= 0 {
		l.Timeout = DefaultTimeout
	}
	if l.MaxTimeout <= 0 {
		l.MaxTimeout = MaxTimeout
	}
	if l.MaxTimeout < l.Timeout {
		l.MaxTimeout = l.Timeout
	}
	if l.MemoryBytes == 0 {
		l.MemoryBytes = DefaultMemoryBytes
	}
	if l.MaxStackSlots == 0 {
		l.MaxStackSlots = DefaultMaxStackSlots
	}
	if l.MaxCalls <= 0 {
		l.MaxCalls = DefaultMaxCalls
	}
	if l.MaxSourceBytes <= 0 {
		l.MaxSourceBytes = DefaultMaxSourceBytes
	}
	if l.MaxOutputBytes <= 0 {
		l.MaxOutputBytes = DefaultMaxOutputBytes
	}
	if l.MaxLogEntries <= 0 {
		l.MaxLogEntries = DefaultMaxLogEntries
	}
	return l
}

// ExecRequest describes one sandboxed snippet execution.
type ExecRequest struct {
	Code     string
	Timeout  time.Duration // optional per-call timeout, clamped to Limits.MaxTimeout
	Builtins []ToolDescriptor
	Plugins  []PluginTool
	Invoker  ToolInvoker
	Limits   Limits
}

// ExecResult holds the captured output of a completed snippet execution.
type ExecResult struct {
	Value      string     // formatted return value ("" when undefined)
	Logs       []string   // captured console.log / warn / error lines
	Truncated  bool       // true when logs or output exceeded MaxOutputBytes
	Calls      int        // total binding calls attempted
	APICallLog APICallLog // ordered audit log of octo.* / plugins.* calls
}

// Engine executes TypeScript/JavaScript snippets in an isolated sandbox.
type Engine interface {
	Run(ctx context.Context, req ExecRequest) (ExecResult, error)
}

// IsSandboxError reports whether err is a snippet/sandbox failure that should
// be returned to the model as a tool error result rather than aborting the turn.
func IsSandboxError(err error) bool {
	return errors.Is(err, ErrTimeout) ||
		errors.Is(err, ErrMemoryLimit) ||
		errors.Is(err, ErrStackOverflow) ||
		errors.Is(err, ErrMaxCalls) ||
		errors.Is(err, ErrSourceTooLarge) ||
		errors.Is(err, ErrCompile) ||
		errors.Is(err, ErrRuntime)
}
