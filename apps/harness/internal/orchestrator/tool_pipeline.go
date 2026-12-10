package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

type modDecisionKey struct{}

func withModDecision(ctx context.Context, dec modes.PolicyDecision) context.Context {
	if dec == modes.DecisionUnmatched {
		return ctx
	}
	return context.WithValue(ctx, modDecisionKey{}, dec)
}

func modDecisionFromContext(ctx context.Context) modes.PolicyDecision {
	if d, ok := ctx.Value(modDecisionKey{}).(modes.PolicyDecision); ok {
		return d
	}
	return modes.DecisionUnmatched
}

// runtimeToolInvoker implements middleware.ToolInvoker bound to one turn runtime
// and agent ID. Built-in tools, MCP tools, ACP fs/*, ACP terminal/*, ACP
// request_permission, and Code Mode bindings all traverse this single pipeline.
type runtimeToolInvoker struct {
	rt      *runtime
	agentID string
}

func (rt *runtime) toolInvoker(agentID string) *runtimeToolInvoker {
	return &runtimeToolInvoker{rt: rt, agentID: agentID}
}

// checkBefore runs HookBeforeToolCall and active Mod ToolPolicy evaluation.
type beforeCheckResult struct {
	aborted      bool
	abortReason  string
	shortCircuit bool
	shortResult  *middleware.ToolResult
	mutatedInput json.RawMessage
	identity     middleware.ToolIdentity
	modDecision  modes.PolicyDecision
}

func (inv *runtimeToolInvoker) checkBefore(ctx context.Context, req middleware.ToolCallRequest) (beforeCheckResult, error) {
	rt := inv.rt
	req = inv.fillDefaults(req)
	rawIn := normalizeJSONInput(req.Input)
	finalIn := rawIn
	ident := req.Identity

	var pipe *middleware.Pipeline
	if rt != nil && rt.o != nil {
		pipe = rt.o.opts.Middleware
	}
	if pipe != nil && pipe.HasHooks(middleware.HookBeforeToolCall) {
		inCtx := middleware.ToolCallContext{
			ProjectID:   req.ProjectID,
			SessionID:   req.SessionID,
			AgentID:     req.AgentID,
			TurnID:      req.TurnID,
			ToolUseID:   req.ToolUseID,
			ToolName:    ident.RawName,
			Input:       rawIn,
			Source:      req.Source,
			PolicyOnly:  req.PolicyOnly,
			Enforcement: req.Enforcement,
			Identity:    ident,
			Mode:        req.Mode,
		}
		outCtx, res, err := pipe.RunBeforeToolCall(ctx, inCtx)
		if ctx.Err() != nil {
			return beforeCheckResult{}, ctx.Err()
		}
		if err != nil || res.Action == middleware.ActionAbort {
			reason := firstString(outCtx.DenyReason, res.Reason)
			if reason == "" && err != nil {
				reason = err.Error()
			}
			if reason == "" {
				reason = "Blocked by tool policy."
			}
			return beforeCheckResult{aborted: true, abortReason: rt.safeRedact(reason), identity: ident}, nil
		}
		if res.Action == middleware.ActionShortCircuit {
			if !req.PolicyOnly && outCtx.Result != nil {
				cp := *outCtx.Result
				cp.Output = rt.safeRedact(cp.Output)
				return beforeCheckResult{
					shortCircuit: true,
					shortResult:  &cp,
					mutatedInput: finalIn,
					identity:     ident,
				}, nil
			}
			reason := firstString(outCtx.DenyReason, res.Reason, "Blocked by tool policy.")
			return beforeCheckResult{aborted: true, abortReason: rt.safeRedact(reason), identity: ident}, nil
		}
		if !req.PolicyOnly && len(outCtx.Input) > 0 && json.Valid(outCtx.Input) {
			finalIn = outCtx.Input
			p, c := middleware.ExtractPathAndCommand(finalIn)
			if p != "" {
				ident.Path = p
			}
			if c != "" {
				ident.Command = c
			}
		}
	}

	var modDec modes.PolicyDecision
	if rt != nil && rt.activeMod != nil && rt.activeMod.ToolPolicy != nil {
		relPath := rt.relPathForPolicy(ident.Path)
		dec, reason := modes.EvaluatePolicy(rt.activeMod.ToolPolicy, ident.ToolKind, relPath)
		if dec == modes.DecisionDeny {
			if reason == "" {
				reason = fmt.Sprintf("Blocked by mode %q policy (%s).", rt.activeMod.Name, ident.ToolKind)
			}
			return beforeCheckResult{aborted: true, abortReason: rt.safeRedact(reason), identity: ident}, nil
		}
		modDec = dec
	}

	return beforeCheckResult{
		mutatedInput: finalIn,
		identity:     ident,
		modDecision:  modDec,
	}, nil
}

// runAfter executes HookAfterToolCall (if registered), redacts the result, and
// emits eventbus.TopicToolExecuted with normalized identity and enforcement.
func (inv *runtimeToolInvoker) runAfter(ctx context.Context, req middleware.ToolCallRequest, ident middleware.ToolIdentity, finalIn json.RawMessage, output string, isErr bool, durationMs int64) (string, bool) {
	rt := inv.rt
	req = inv.fillDefaults(req)
	out := rt.safeRedact(output)

	var pipe *middleware.Pipeline
	if rt != nil && rt.o != nil {
		pipe = rt.o.opts.Middleware
	}
	if pipe != nil && pipe.HasHooks(middleware.HookAfterToolCall) {
		afterCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), hookExecTimeout)
		afterIn := middleware.AfterToolCallContext{
			ProjectID:   req.ProjectID,
			SessionID:   req.SessionID,
			AgentID:     req.AgentID,
			TurnID:      req.TurnID,
			ToolUseID:   req.ToolUseID,
			ToolName:    ident.RawName,
			Input:       rt.safeRedactBytes(finalIn),
			Output:      out,
			IsError:     isErr,
			DurationMs:  durationMs,
			Source:      req.Source,
			Enforcement: req.Enforcement,
			Identity:    ident,
			Mode:        req.Mode,
		}
		afterOut, _, afterErr := pipe.RunAfterToolCall(afterCtx, afterIn)
		cancel()
		if afterErr == nil {
			out = rt.safeRedact(afterOut.Output)
			isErr = afterOut.IsError
		}
	}

	if rt != nil && rt.o != nil {
		rt.o.emitToolExecutedNormalized(req.ProjectID, req.SessionID, rt.turnID, req.AgentID, req.ToolUseID, ident, req.Enforcement, req.Mode, rt.redactJSON(finalIn), isErr, durationMs, req.Source)
	}
	return out, isErr
}

// Invoke implements middleware.ToolInvoker.
func (inv *runtimeToolInvoker) Invoke(ctx context.Context, req middleware.ToolCallRequest, exec middleware.ToolExecFunc) (middleware.ToolCallOutcome, error) {
	req = inv.fillDefaults(req)
	before, err := inv.checkBefore(ctx, req)
	if err != nil {
		return middleware.ToolCallOutcome{}, err
	}
	if before.aborted {
		return middleware.ToolCallOutcome{
			Output:      before.abortReason,
			IsError:     true,
			Aborted:     true,
			AbortReason: before.abortReason,
		}, nil
	}
	if before.shortCircuit && before.shortResult != nil {
		out, isErr := inv.runAfter(ctx, req, before.identity, before.mutatedInput, before.shortResult.Output, before.shortResult.IsError, 0)
		return middleware.ToolCallOutcome{
			Output:       out,
			IsError:      isErr,
			ShortCircuit: true,
			MutatedInput: before.mutatedInput,
		}, nil
	}
	if exec == nil {
		return middleware.ToolCallOutcome{MutatedInput: before.mutatedInput}, nil
	}
	execCtx := withModDecision(ctx, before.modDecision)
	start := time.Now()
	rawOut, isErr, err := exec(execCtx, before.mutatedInput)
	if err != nil {
		return middleware.ToolCallOutcome{}, err
	}
	dur := time.Since(start).Milliseconds()
	out, isErr := inv.runAfter(ctx, req, before.identity, before.mutatedInput, rawOut, isErr, dur)
	return middleware.ToolCallOutcome{
		Output:       out,
		IsError:      isErr,
		DurationMs:   dur,
		MutatedInput: before.mutatedInput,
	}, nil
}

func (inv *runtimeToolInvoker) fillDefaults(req middleware.ToolCallRequest) middleware.ToolCallRequest {
	rt := inv.rt
	if req.ProjectID == "" && rt != nil && rt.db != nil {
		req.ProjectID = rt.pid()
	}
	if req.SessionID == "" && rt != nil {
		req.SessionID = rt.sessionID
	}
	if req.AgentID == "" {
		req.AgentID = inv.agentID
	}
	if req.TurnID == "" && rt != nil {
		req.TurnID = strconv.FormatInt(rt.turnID, 10)
	}
	if req.Mode == "" && rt != nil {
		req.Mode = rt.mode
	}
	if req.Enforcement == "" {
		req.Enforcement = middleware.EnforcementFull
	}
	if req.Source == "" {
		req.Source = "builtin"
	}
	if req.Identity.AgentID == "" {
		req.Identity.AgentID = req.AgentID
	}
	if req.Identity.ToolKind == "" {
		req.Identity.ToolKind = middleware.NormalizeToolKind(req.Identity.RawName)
	}
	return req
}

func (rt *runtime) safeRedact(s string) string {
	if rt == nil || rt.o == nil || rt.db == nil {
		return s
	}
	return rt.redact(s)
}

func (rt *runtime) safeRedactBytes(b []byte) []byte {
	if rt == nil || rt.o == nil || rt.db == nil {
		return b
	}
	return rt.redactBytes(b)
}

// relPathForPolicy converts an absolute or folder-relative path into a clean
// slash-separated workspace-relative path for glob matching.
func (rt *runtime) relPathForPolicy(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if filepath.IsAbs(p) {
		if _, _, rel, err := rt.locate(p); err == nil {
			return rel
		}
		return filepath.ToSlash(filepath.Clean(p))
	}
	return filepath.ToSlash(filepath.Clean(p))
}

func (o *Orchestrator) emitToolExecutedNormalized(pid, sid string, turnID int64, agentID, toolUseID string, ident middleware.ToolIdentity, enforcement middleware.Enforcement, mode string, input any, isErr bool, durationMs int64, src string) {
	o.publishBus(eventbus.TopicToolExecuted, pid, sid, map[string]any{
		"turnId":      turnID,
		"agentId":     agentID,
		"toolUseId":   toolUseID,
		"toolName":    ident.RawName,
		"identity":    ident,
		"enforcement": string(enforcement),
		"mode":        mode,
		"input":       input,
		"isError":     isErr,
		"durationMs":  durationMs,
		"source":      src,
	})
}

// modPolicyForTool evaluates the active Mod's ToolPolicy for a built-in tool call.
// Used inside guardMode so allow entries (e.g. Docs writer allowing *.md writes
// under baseMode "plan") override read-only mode, while deny entries block cleanly.
func (rt *runtime) modPolicyForTool(rawName string, input json.RawMessage) (modes.PolicyDecision, string) {
	if rt.activeMod == nil || rt.activeMod.ToolPolicy == nil {
		return modes.DecisionUnmatched, ""
	}
	ident := middleware.NormalizeToolIdentity("", rawName, "", input)
	return modes.EvaluatePolicy(rt.activeMod.ToolPolicy, ident.ToolKind, rt.relPathForPolicy(ident.Path))
}

// ToolInvoker returns a middleware.ToolInvoker bound to this runtime and agent.
func (rt *runtime) buildCodeModeContext(a projectstore.Agent, reg *tools.Registry) CodeModeBuildContext {
	return CodeModeBuildContext{
		ProjectID:   rt.pid(),
		SessionID:   rt.sessionID,
		AgentID:     a.ID,
		TurnID:      rt.turnID,
		Mode:        rt.mode,
		Registry:    reg,
		Invoker:     rt.toolInvoker(a.ID),
		PluginTools: rt.o.opts.PluginTools,
		Limits:      rt.o.opts.Limits,
		Redact:      rt.redact,
	}
}
