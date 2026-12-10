package orchestrator

import (
	"context"
	"encoding/json"

	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

// PluginToolSource supplies active plugin-declared tools and executes `tool/call`
// RPCs against plugin backends. *extensions.Manager satisfies this interface.
type PluginToolSource interface {
	ActiveTools() []extensions.PluginTool
	CallTool(ctx context.Context, pluginID, toolName string, input json.RawMessage, meta extensions.ToolCallMeta) (output string, isError bool, err error)
}

// PluginModeSource supplies active plugin-contributed modes.
// *extensions.Manager satisfies this interface.
type PluginModeSource interface {
	ActiveModes() []modes.PluginMod
}

// CodeModeBuildContext passes everything a CodeModeFactory needs to build the
// `run_code` tool and its `.d.ts` prompt section without importing orchestrator
// internals.
type CodeModeBuildContext struct {
	ProjectID   string
	SessionID   string
	AgentID     string
	TurnID      int64
	Mode        string
	Registry    *tools.Registry
	Invoker     middleware.ToolInvoker
	PluginTools PluginToolSource
	Limits      tools.Limits
	Redact      func(string) string
}

// CodeModeFactory builds the `run_code` tool definition and `.d.ts` prompt
// guidance when a project has code_mode enabled.
type CodeModeFactory interface {
	BuildRunCode(ctx CodeModeBuildContext) (tool tools.Def, promptSection string, err error)
}
