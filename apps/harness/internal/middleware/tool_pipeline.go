package middleware

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// ToolCallRequest describes a single tool invocation entering the normalized
// agent-agnostic pipeline across built-in tools, MCP, ACP, and Code Mode.
type ToolCallRequest struct {
	ProjectID   string
	SessionID   string
	AgentID     string
	TurnID      string
	ToolUseID   string
	Source      string // "builtin" | "mcp" | "acp" | "acp_fs" | "acp_terminal" | "codemode"
	Enforcement Enforcement
	PolicyOnly  bool // true when input mutation / synthetic short-circuit cannot apply
	Mode        string
	Identity    ToolIdentity
	Input       json.RawMessage
}

// ToolCallOutcome is the final result of a pipelined tool invocation.
type ToolCallOutcome struct {
	Output       string
	IsError      bool
	Aborted      bool
	AbortReason  string
	ShortCircuit bool
	DurationMs   int64
	MutatedInput json.RawMessage
}

// ToolExecFunc executes the underlying tool once beforeToolCall and guards pass.
type ToolExecFunc func(ctx context.Context, input json.RawMessage) (output string, isError bool, err error)

// ToolInvoker runs a single tool call through beforeToolCall hooks, mode/mod
// policy guards, exec, redaction, afterToolCall hooks, and event bus emission.
type ToolInvoker interface {
	Invoke(ctx context.Context, req ToolCallRequest, exec ToolExecFunc) (ToolCallOutcome, error)
}

type toolSourceKey struct{}

// WithToolSource tags ctx with the origin of a tool call ("builtin", "mcp", "codemode", etc.).
func WithToolSource(ctx context.Context, source string) context.Context {
	return context.WithValue(ctx, toolSourceKey{}, source)
}

// ToolSource returns the tool source tagged on ctx, defaulting to "builtin".
func ToolSource(ctx context.Context) string {
	if s, ok := ctx.Value(toolSourceKey{}).(string); ok && s != "" {
		return s
	}
	return "builtin"
}

// NormalizeToolKind maps built-in, ACP, and generic tool names/kinds to one of
// the 7 canonical ToolKind values.
func NormalizeToolKind(rawName string) ToolKind {
	n := strings.ToLower(strings.TrimSpace(rawName))
	switch n {
	case "read_file", "list_dir", "list_files", "fs/read_text_file", "read", "read_note", "read_notes":
		return ToolKindRead
	case "write_file", "fs/write_text_file", "write", "create_file", "delete", "move":
		return ToolKindWrite
	case "edit", "edit_file", "patch", "apply_patch":
		return ToolKindEdit
	case "bash", "exec", "execute", "shell", "run_command", "run_code",
		"terminal/create", "terminal/output", "terminal/wait_for_exit", "terminal/kill", "terminal/release":
		return ToolKindExec
	case "web_fetch", "fetch", "http_fetch":
		return ToolKindFetch
	case "glob", "search", "search_files", "grep", "find", "ripgrep", "search_notes":
		return ToolKindSearch
	}
	if strings.HasPrefix(n, "terminal/") {
		return ToolKindExec
	}
	if strings.Contains(n, "write") && strings.Contains(n, "file") {
		return ToolKindWrite
	}
	if strings.Contains(n, "edit") && strings.Contains(n, "file") {
		return ToolKindEdit
	}
	if strings.Contains(n, "read") && strings.Contains(n, "file") {
		return ToolKindRead
	}
	return ToolKindOther
}

// NormalizeACPKind maps an ACP tool_call.kind (read, edit, delete, move, search,
// execute, think, fetch, other) and optional title/rawName to a canonical ToolKind.
func NormalizeACPKind(acpKind, rawName string) ToolKind {
	switch strings.ToLower(strings.TrimSpace(acpKind)) {
	case "read":
		return ToolKindRead
	case "edit":
		// Distinguish full-file writes from targeted edits when rawName indicates write.
		low := strings.ToLower(strings.TrimSpace(rawName))
		if low == "write_file" || low == "fs/write_text_file" || strings.HasPrefix(low, "write ") {
			return ToolKindWrite
		}
		return ToolKindEdit
	case "delete", "move":
		return ToolKindWrite
	case "execute":
		return ToolKindExec
	case "fetch":
		return ToolKindFetch
	case "search":
		return ToolKindSearch
	}
	if rawName != "" {
		return NormalizeToolKind(rawName)
	}
	return ToolKindOther
}

// NormalizeToolIdentity builds a ToolIdentity from agentID, tool name, optional
// ACP kind, and JSON input payload (extracting path and command when present).
func NormalizeToolIdentity(agentID, rawName, acpKind string, input json.RawMessage) ToolIdentity {
	kind := NormalizeToolKind(rawName)
	if acpKind != "" {
		kind = NormalizeACPKind(acpKind, rawName)
	}
	path, cmd := ExtractPathAndCommand(input)
	return ToolIdentity{
		AgentID:  agentID,
		ToolKind: kind,
		Path:     path,
		Command:  cmd,
		RawName:  rawName,
	}
}

// ExtractPathAndCommand extracts normalized file path and shell command fields
// from a tool's JSON input payload (handling both flat and nested raw_input).
func ExtractPathAndCommand(input json.RawMessage) (path, command string) {
	if len(input) == 0 {
		return "", ""
	}
	var in struct {
		Path      string          `json:"path"`
		FilePath  string          `json:"file_path"`
		FileCamel string          `json:"filePath"`
		Command   any             `json:"command"`
		Cmd       any             `json:"cmd"`
		Args      []string        `json:"args"`
		RawInput  json.RawMessage `json:"raw_input"`
		Locations []struct {
			Path string `json:"path"`
		} `json:"locations"`
	}
	if json.Unmarshal(input, &in) != nil {
		return "", ""
	}
	for _, p := range []string{in.Path, in.FilePath, in.FileCamel} {
		if p = strings.TrimSpace(p); p != "" {
			path = p
			break
		}
	}
	if path == "" && len(in.Locations) > 0 {
		path = strings.TrimSpace(in.Locations[0].Path)
	}
	command = stringifyCommand(in.Command, in.Cmd, in.Args)
	if (path == "" || command == "") && len(in.RawInput) > 0 && string(in.RawInput) != "null" {
		rp, rc := ExtractPathAndCommand(in.RawInput)
		if path == "" {
			path = rp
		}
		if command == "" {
			command = rc
		}
	}
	return path, command
}

func stringifyCommand(primary, alt any, args []string) string {
	for _, v := range []any{primary, alt} {
		switch c := v.(type) {
		case string:
			c = strings.TrimSpace(c)
			if c != "" {
				if len(args) > 0 {
					return strings.TrimSpace(c + " " + strings.Join(args, " "))
				}
				return c
			}
		case []any:
			parts := make([]string, 0, len(c))
			for _, x := range c {
				parts = append(parts, fmt.Sprint(x))
			}
			if s := strings.TrimSpace(strings.Join(parts, " ")); s != "" {
				return s
			}
		}
	}
	return ""
}
