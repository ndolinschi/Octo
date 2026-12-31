package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/ndolinschi/Octo/apps/harness/internal/codemode"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

// CodeModeOption configures NewCodeModeFactory.
type CodeModeOption func(*codeModeFactory)

// WithCodeModeEngine overrides the sandbox engine (defaults to QuickJSEngine).
func WithCodeModeEngine(e codemode.Engine) CodeModeOption {
	return func(f *codeModeFactory) { f.engine = e }
}

// WithCodeModeLimits overrides sandbox resource limits (zero fields use defaults).
func WithCodeModeLimits(l codemode.Limits) CodeModeOption {
	return func(f *codeModeFactory) { f.limits = l }
}

type codeModeFactory struct {
	engine codemode.Engine
	limits codemode.Limits
}

// NewCodeModeFactory returns a CodeModeFactory backed by internal/codemode's
// isolated QuickJS sandbox. Every octo.* binding runs through the agent's
// guarded, middleware-wrapped registry and every plugins.* binding runs through
// the normalized middleware.ToolInvoker pipeline.
func NewCodeModeFactory(opts ...CodeModeOption) CodeModeFactory {
	f := &codeModeFactory{engine: codemode.NewQuickJSEngine()}
	for _, opt := range opts {
		if opt != nil {
			opt(f)
		}
	}
	return f
}

func (f *codeModeFactory) BuildRunCode(bctx CodeModeBuildContext) (tools.Def, string, error) {
	var builtins []codemode.ToolDescriptor
	if bctx.Registry != nil {
		for _, d := range bctx.Registry.All() {
			if d.Name == "" || d.Name == codemode.ToolRunCode {
				continue
			}
			builtins = append(builtins, codemode.ToolDescriptor{
				Name:        d.Name,
				Description: d.Description,
				InputSchema: d.InputSchema,
			})
		}
	}

	var pluginTools []codemode.PluginTool
	if bctx.PluginTools != nil {
		for _, pt := range bctx.PluginTools.ActiveTools() {
			pluginTools = append(pluginTools, codemode.PluginTool{
				PluginID:     pt.PluginID,
				ToolName:     pt.Spec.Name,
				Description:  pt.Spec.Description,
				InputSchema:  pt.Spec.InputSchema,
				OutputSchema: pt.Spec.OutputSchema,
				ReadOnly:     pt.Spec.ReadOnly,
			})
		}
	}

	dts := codemode.GenerateDTS(builtins, pluginTools)
	lim := f.limits
	if lim.MaxOutputBytes <= 0 {
		lim.MaxOutputBytes = bctx.Limits.Resolved().ResultBytes
	}

	inv := &codeModeInvoker{bctx: bctx}
	def := codemode.NewRunCodeTool(codemode.ToolConfig{
		Engine:                  f.engine,
		Builtins:                builtins,
		Plugins:                 pluginTools,
		Invoker:                 inv,
		Limits:                  lim,
		DTS:                     dts,
		IncludeDTSInDescription: true,
	})
	return def, codemode.PromptSection(dts), nil
}

type codeModeInvoker struct {
	bctx CodeModeBuildContext
	seq  atomic.Int64
}

func (inv *codeModeInvoker) Invoke(ctx context.Context, call codemode.ToolInvocation) (codemode.ToolOutcome, error) {
	n := inv.seq.Add(1)
	parentID := tools.ToolUseID(ctx)
	if parentID == "" {
		parentID = "cm"
	}
	callID := fmt.Sprintf("%s#%d", parentID, n)
	callCtx := tools.WithToolUseID(middleware.WithToolSource(ctx, "codemode"), callID)

	if call.PluginID != "" {
		return inv.invokePlugin(callCtx, callID, call)
	}
	return inv.invokeBuiltin(callCtx, call)
}

func (inv *codeModeInvoker) invokeBuiltin(ctx context.Context, call codemode.ToolInvocation) (codemode.ToolOutcome, error) {
	if inv.bctx.Registry == nil {
		return codemode.ToolOutcome{Output: fmt.Sprintf("tool %q is not available", call.RawName), IsError: true}, nil
	}
	def, ok := inv.bctx.Registry.Get(call.RawName)
	if !ok {
		return codemode.ToolOutcome{Output: fmt.Sprintf("tool %q is not available", call.RawName), IsError: true}, nil
	}
	// bctx.Registry already wraps every tool with guardTools, guardMode, and
	// wrapToolMiddleware (which reads middleware.ToolSource(ctx) == "codemode").
	out, isErr, err := def.Handle(ctx, call.Input)
	if err != nil {
		return codemode.ToolOutcome{}, err
	}
	if inv.bctx.Redact != nil {
		out = inv.bctx.Redact(out)
	}
	o := codemode.ToolOutcome{Output: out, IsError: isErr}
	if isErr {
		if blocked, reason := inferBuiltinBlocked(out); blocked {
			o.Blocked = true
			o.Aborted = true
			o.BlockReason = reason
		}
	}
	return o, nil
}

func inferBuiltinBlocked(output string) (bool, string) {
	msg := strings.TrimSpace(output)
	if strings.HasPrefix(strings.ToLower(msg), "blocked by") {
		return true, msg
	}
	return false, ""
}

func (inv *codeModeInvoker) invokePlugin(ctx context.Context, callID string, call codemode.ToolInvocation) (codemode.ToolOutcome, error) {
	if inv.bctx.PluginTools == nil {
		return codemode.ToolOutcome{Output: "plugin tool source unavailable", IsError: true}, nil
	}
	rawName := "plugin:" + call.PluginID + ":" + call.ToolName
	turnID := strconv.FormatInt(inv.bctx.TurnID, 10)
	execPlugin := func(execCtx context.Context, mutatedIn json.RawMessage) (string, bool, error) {
		meta := extensions.ToolCallMeta{
			ProjectID: inv.bctx.ProjectID,
			SessionID: inv.bctx.SessionID,
			AgentID:   inv.bctx.AgentID,
			TurnID:    turnID,
			ToolUseID: callID,
		}
		return inv.bctx.PluginTools.CallTool(execCtx, call.PluginID, call.ToolName, mutatedIn, meta)
	}

	if inv.bctx.Invoker != nil {
		outcome, err := inv.bctx.Invoker.Invoke(ctx, middleware.ToolCallRequest{
			ProjectID:   inv.bctx.ProjectID,
			SessionID:   inv.bctx.SessionID,
			AgentID:     inv.bctx.AgentID,
			TurnID:      turnID,
			ToolUseID:   callID,
			Source:      "codemode",
			Enforcement: middleware.EnforcementFull,
			Mode:        inv.bctx.Mode,
			Identity: middleware.ToolIdentity{
				AgentID:  inv.bctx.AgentID,
				ToolKind: middleware.ToolKindOther,
				RawName:  rawName,
			},
			Input: call.Input,
		}, execPlugin)
		if err != nil {
			return codemode.ToolOutcome{}, err
		}
		return codemode.ToolOutcome{
			Output:      outcome.Output,
			IsJSON:      true,
			IsError:     outcome.IsError,
			Blocked:     outcome.Aborted,
			Aborted:     outcome.Aborted,
			BlockReason: outcome.AbortReason,
			DurationMs:  outcome.DurationMs,
		}, nil
	}

	out, isErr, err := execPlugin(ctx, call.Input)
	if err != nil {
		return codemode.ToolOutcome{}, err
	}
	if inv.bctx.Redact != nil {
		out = inv.bctx.Redact(out)
	}
	return codemode.ToolOutcome{Output: out, IsJSON: true, IsError: isErr}, nil
}
