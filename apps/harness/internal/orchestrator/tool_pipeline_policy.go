package orchestrator

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/toolguard"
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

func previewToolArgs(input json.RawMessage, max int) string {
	if max <= 0 {
		max = 240
	}
	s := strings.TrimSpace(string(input))
	if s == "" {
		return ""
	}
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i] + "…"
		}
		n++
	}
	return s
}

func (o *Orchestrator) emitToolBlockedNormalized(pid, sid string, turnID int64, agentID, toolUseID string, ident middleware.ToolIdentity, mode string, input json.RawMessage, reason, src string) {
	if o == nil {
		return
	}
	if strings.TrimSpace(reason) == "" {
		reason = "Blocked by tool policy."
	}
	entry := toolguard.Call{
		ID:          strings.TrimSpace(toolUseID),
		Tool:        ident.RawName,
		ArgsPreview: previewToolArgs(input, 280),
		Reason:      reason,
		SessionID:   sid,
		ProjectID:   pid,
		Source:      toolguard.MapRuntimeSource(src),
	}
	if o.opts.ToolGuard != nil {
		entry = o.opts.ToolGuard.Record(entry)
	}
	payload := map[string]any{
		"id":          entry.ID,
		"timestamp":   entry.Timestamp,
		"tool":        entry.Tool,
		"argsPreview": entry.ArgsPreview,
		"reason":      entry.Reason,
		"sessionId":   entry.SessionID,
		"projectId":   entry.ProjectID,
		"source":      entry.Source,
	}
	if entry.RuleID != "" {
		payload["ruleId"] = entry.RuleID
	}
	if entry.PluginID != "" {
		payload["pluginId"] = entry.PluginID
	}
	o.publishBus(eventbus.TopicToolBlocked, pid, sid, payload)
	o.recordToolBlockedEvidence(pid, sid, agentID, ident, input, reason, src, entry)
}

func (o *Orchestrator) recordToolBlockedEvidence(pid, sid, agentID string, ident middleware.ToolIdentity, input json.RawMessage, reason, src string, entry toolguard.Call) {
	act := evidence.Actor{ProjectID: pid, SessionID: sid, AgentID: agentID}
	ruleID := entry.RuleID
	if ruleID == "" {
		ruleID = evidence.RuleModPolicy
	}
	action := evidence.ActionPrivilegedCommand
	if toolguard.MapRuntimeSource(src) == toolguard.SourceBoundaryCheck {
		action = evidence.ActionBoundaryCheck
	}
	cmd := ident.Command
	if cmd == "" && len(input) > 0 {
		var in struct{ Command string }
		_ = json.Unmarshal(input, &in)
		cmd = in.Command
	}
	evidence.RecordBlocked(act, action, "", cmd, ident.Path, reason, ruleID)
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
