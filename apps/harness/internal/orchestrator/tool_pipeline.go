package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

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
	rt := inv.rt
	if rt != nil {
		defer evidence.BeginRequest(evidence.Actor{
			ProjectID: req.ProjectID,
			SessionID: req.SessionID,
			AgentID:   req.AgentID,
		})()
	}
	before, err := inv.checkBefore(ctx, req)
	if err != nil {
		return middleware.ToolCallOutcome{}, err
	}
	if before.aborted {
		rt := inv.rt
		if rt != nil && rt.o != nil {
			rawIn := normalizeJSONInput(req.Input)
			redactedIn := json.RawMessage(rt.safeRedactBytes(rawIn))
			tid := int64(0)
			if rt.turnID != 0 {
				tid = rt.turnID
			}
			rt.o.emitToolBlockedNormalized(req.ProjectID, req.SessionID, tid, req.AgentID, req.ToolUseID, before.identity, req.Mode, redactedIn, before.abortReason, req.Source)
		}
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
