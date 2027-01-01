package codemode

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

// GenerateRunCodeResultDTS declares the JSON shape returned by the run_code tool.
func GenerateRunCodeResultDTS() string {
	return `/** JSON returned by the run_code tool (parse tool result text as JSON). */
interface RunCodeToolResult {
  text: string;
  apiCallLog: {
    total: number;
    dropped?: number;
    entries: Array<{
      seq: number;
      method: string;
      argsPreview?: string;
      startedAt: string;
      durationMs?: number;
      outcome: "ok" | "error" | "blocked" | "in_flight" | "cancelled";
      reason?: string;
      resultSummary?: string;
    }>;
  };
}`
}

const runCodeSchema = `{"type":"object","properties":{` +
	`"code":{"type":"string","description":"TypeScript or JavaScript body executed inside an async function. Call await octo.* and await plugins.*, use console.log(...) for logs, and return <value> for the result."},` +
	`"timeout_ms":{"type":"integer","description":"Optional execution timeout in milliseconds (default 30000, max 120000)."}` +
	`},"required":["code"]}`

// runCodeResultDoc is embedded in the tool description so agents know the JSON shape.
const runCodeResultDoc = "Returns JSON: `{`text`:`<console logs and return value>`,`apiCallLog`:`{total,dropped,entries[]}`}`. " +
	"Each `apiCallLog.entries[]` item has `seq`, `method` (e.g. `octo.fs.read`), redacted `argsPreview`, `startedAt`, `durationMs`, `outcome` (`ok`|`error`|`blocked`|`in_flight`|`cancelled`), optional `reason`, and `resultSummary` (bytes/items, not full payloads)."

const runCodeTruncHint = "Narrow what your snippet logs or returns (filter, slice, or summarize inside code before returning)."

// ToolConfig configures the run_code tool definition exposed to an agent.
type ToolConfig struct {
	Engine                  Engine // defaults to NewQuickJSEngine()
	Builtins                []ToolDescriptor
	Plugins                 []PluginTool
	Invoker                 ToolInvoker
	Limits                  Limits
	DTS                     string // optional precomputed .d.ts
	IncludeDTSInDescription bool   // true for MCP tools/list where system prompt may not carry .d.ts
}

// NewRunCodeTool builds the `run_code` tools.Def for either the built-in agent
// loop or the ACP MCP server.
func NewRunCodeTool(cfg ToolConfig) tools.Def {
	engine := cfg.Engine
	if engine == nil {
		engine = NewQuickJSEngine()
	}
	lim := cfg.Limits.Resolved()
	dts := cfg.DTS
	if dts == "" {
		dts = GenerateDTS(cfg.Builtins, cfg.Plugins)
	}
	desc := "Run a TypeScript or JavaScript snippet in an isolated sandbox with typed async bindings for enabled Octo and plugin tools. " +
		"Batch multi-step reads, searches, loops, and filtering into a single snippet; use `return <value>` and/or `console.log(...)` for output. " +
		"No direct filesystem, network, or process APIs exist inside the sandbox—use `octo.*` and `plugins.*` bindings. " +
		runCodeResultDoc
	if cfg.IncludeDTSInDescription {
		desc += "\n\nAvailable TypeScript API:\n```ts\n" + strings.TrimSpace(dts) + "\n```"
	}

	return tools.Def{
		Name:        ToolRunCode,
		Description: desc,
		InputSchema: json.RawMessage(runCodeSchema),
		Handle: func(ctx context.Context, raw json.RawMessage) (string, bool, error) {
			var in struct {
				Code      string `json:"code"`
				TimeoutMs int    `json:"timeout_ms"`
			}
			if err := json.Unmarshal(raw, &in); err != nil {
				return "invalid run_code input: " + err.Error(), true, nil
			}
			if strings.TrimSpace(in.Code) == "" {
				return "code is required", true, nil
			}
			var perCallTimeout time.Duration
			if in.TimeoutMs > 0 {
				perCallTimeout = time.Duration(in.TimeoutMs) * time.Millisecond
			}
			res, err := engine.Run(ctx, ExecRequest{
				Code:     in.Code,
				Timeout:  perCallTimeout,
				Builtins: cfg.Builtins,
				Plugins:  cfg.Plugins,
				Invoker:  cfg.Invoker,
				Limits:   lim,
			})
			if err != nil {
				if IsSandboxError(err) {
					return formatSandboxError(res, err, lim.MaxOutputBytes), true, nil
				}
				return "", false, err
			}
			return FormatRunCodeToolResult(res, lim.MaxOutputBytes), false, nil
		},
	}
}

// FormatResult formats captured console logs and the snippet's return value only
// (legacy plain-text shape). Prefer FormatRunCodeToolResult for tool handlers.
func FormatResult(res ExecResult, maxBytes int) string {
	return toolsTruncate(legacyTextResult(res, maxBytes), maxBytes, runCodeTruncHint)
}

func formatSandboxError(res ExecResult, err error, maxBytes int) string {
	var b strings.Builder
	if len(res.Logs) > 0 {
		b.WriteString(strings.Join(res.Logs, "\n"))
		b.WriteString("\n\n")
	}
	fmt.Fprintf(&b, "Error: %s", err.Error())
	payload := FormatRunCodeToolResult(res, maxBytes)
	if parsed, ok := ParseRunCodeToolResult(payload); ok {
		parsed.Text = toolsTruncate(b.String(), maxBytes, runCodeTruncHint)
		if enc, e := json.Marshal(parsed); e == nil {
			return string(enc)
		}
	}
	return toolsTruncate(b.String(), maxBytes, runCodeTruncHint)
}

// PromptSection returns the system-prompt / MCP-instructions block describing
// Code Mode and embedding the generated `.d.ts` API declarations.
func PromptSection(dts string) string {
	return "\nCode Mode is enabled for this project. Call the `run_code` tool with TypeScript or JavaScript to invoke Octo and plugin tools programmatically. " +
		"Combine loops, filtering, and multi-tool workflows into one `run_code` call rather than one tool call per turn. " +
		"All policy guards, approvals, and redactions still apply to every binding call inside `run_code`.\n\n" +
		"TypeScript API available inside `run_code`:\n```ts\n" + strings.TrimSpace(dts) + "\n```\n\n" +
		"`run_code` tool result type:\n```ts\n" + strings.TrimSpace(GenerateRunCodeResultDTS()) + "\n```\n"
}
