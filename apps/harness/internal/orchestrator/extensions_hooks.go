package orchestrator

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

const hookExecTimeout = 5 * time.Second

type toolSourceKey struct{}

func withToolSource(ctx context.Context, src string) context.Context {
	return context.WithValue(ctx, toolSourceKey{}, src)
}

func toolSource(ctx context.Context) string {
	if s, ok := ctx.Value(toolSourceKey{}).(string); ok && s != "" {
		return s
	}
	return "builtin"
}

func (o *Orchestrator) publishBus(typ, pid, sid string, payload any) {
	if o == nil || o.opts.EventBus == nil {
		return
	}
	o.opts.EventBus.Publish(eventbus.Envelope{
		Type:      typ,
		Source:    "harness",
		ProjectID: pid,
		SessionID: sid,
		Payload:   payload,
	})
}

type turnUsageSummary struct {
	InputTokens      int64    `json:"inputTokens"`
	OutputTokens     int64    `json:"outputTokens"`
	CacheReadTokens  int64    `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int64    `json:"cacheWriteTokens,omitempty"`
	CostUSD          *float64 `json:"costUsd,omitempty"`
}

func buildTurnUsage(ctx context.Context, rt *runtime, res agent.Result) turnUsageSummary {
	out := turnUsageSummary{
		InputTokens:      res.Usage.InputTokens,
		OutputTokens:     res.Usage.OutputTokens,
		CacheReadTokens:  res.Usage.CacheReadTokens,
		CacheWriteTokens: res.Usage.CacheWriteTokens,
	}
	if rt == nil || rt.db == nil || rt.turnID == 0 {
		return out
	}
	_, _, _, started, err := rt.db.MessageText(ctx, rt.turnID)
	if err != nil || started == "" {
		return out
	}
	tok, cost, err := rt.db.TurnUsageIn(ctx, started, rt.sessionID)
	if err != nil {
		return out
	}
	if rt.isACPOrchestrator() {
		out.InputTokens = tok.Input
		out.OutputTokens = tok.Output
	}
	out.CostUSD = cost
	return out
}

func (o *Orchestrator) runBeforeTurnHook(ctx context.Context, rt *runtime, orch *projectstore.Agent) (shortCircuit bool, reply string, err error) {
	if o == nil || o.opts.Middleware == nil || !o.opts.Middleware.HasHooks(middleware.HookBeforeTurn) {
		return false, "", nil
	}
	redactedPrompt := rt.redact(rt.request)
	in := middleware.TurnContext{
		ProjectID: rt.pid(),
		SessionID: rt.sessionID,
		AgentID:   orch.ID,
		TurnID:    strconv.FormatInt(rt.turnID, 10),
		IsACP:     rt.isACPOrchestrator(),
		Model:     orch.Model,
		Mode:      rt.mode,
		Prompt:    redactedPrompt,
		Metadata:  map[string]any{},
	}
	tc, res, err := o.opts.Middleware.RunBeforeTurn(ctx, in)
	if err != nil || res.Action == middleware.ActionAbort {
		reason := firstString(tc.AbortReason, res.Reason)
		if reason == "" && err != nil {
			reason = err.Error()
		}
		if reason == "" {
			reason = "blocked by middleware"
		}
		ue := usererr.ExtensionMiddlewareAborted(rt.redact(reason))
		if err != nil {
			ue = ue.Caused(err)
		}
		return false, "", ue
	}
	applyTurnMutations(rt, orch, tc, redactedPrompt)
	if res.Action == middleware.ActionShortCircuit {
		if strings.TrimSpace(tc.SyntheticReply) == "" && strings.TrimSpace(tc.AbortReason) != "" {
			return false, "", usererr.ExtensionMiddlewareAborted(rt.redact(tc.AbortReason))
		}
		return true, rt.redact(tc.SyntheticReply), nil
	}
	return false, "", nil
}

func emitSyntheticReply(ctx context.Context, rt *runtime, agentID, synth string) {
	if synth == "" {
		return
	}
	sink := &agentSink{rt: rt, agentID: agentID}
	sink.TextDelta(synth)
	_ = sink.Message(ctx, "assistant", anthropic.NewAssistantMessage(anthropic.NewTextBlock(synth)))
}

func applyTurnMutations(rt *runtime, orch *projectstore.Agent, tc middleware.TurnContext, redactedPrompt string) {
	if tc.Prompt != "" && tc.Prompt != redactedPrompt {
		rt.request = tc.Prompt
		rt.promptOverridden = true
	}
	if strings.TrimSpace(tc.ExtraSystemPrompt) != "" {
		rt.extraSystemPrompt = tc.ExtraSystemPrompt
	}
	if len(tc.ExtraContextBlocks) > 0 {
		rt.extraContextBlocks = slices.Clone(tc.ExtraContextBlocks)
	}
	if tc.Mode != "" && projectstore.ValidMode(tc.Mode) {
		rt.mode = tc.Mode
	}
	if tc.Model != "" && tc.Model != orch.Model {
		orch.Model = tc.Model
		rt.models.Orchestrator = tc.Model
	}
	if len(tc.Metadata) > 0 {
		rt.turnMeta = maps.Clone(tc.Metadata)
	}
}

func (o *Orchestrator) runAfterTurnHook(ctx context.Context, rt *runtime, orchID string, status projectstore.AgentStatus, res agent.Result, problem, notice *usererr.Error) (string, turnUsageSummary, string) {
	redactedReply := rt.redact(res.Text)
	afterCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), hookExecTimeout)
	defer cancel()

	usage := buildTurnUsage(afterCtx, rt, res)
	var errStr, noticeStr string
	if problem != nil {
		errStr = rt.redactProblem(problem).Message
	}
	if notice != nil {
		noticeStr = rt.redactProblem(notice).Message
	}
	if o == nil || o.opts.Middleware == nil || !o.opts.Middleware.HasHooks(middleware.HookAfterTurn) {
		return redactedReply, usage, errStr
	}
	in := middleware.AfterTurnContext{
		ProjectID:  rt.pid(),
		SessionID:  rt.sessionID,
		AgentID:    orchID,
		TurnID:     strconv.FormatInt(rt.turnID, 10),
		Status:     string(status),
		ReplyText:  redactedReply,
		Error:      errStr,
		Notice:     noticeStr,
		Usage:      usage,
		DurationMs: time.Since(rt.turnStartedAt).Milliseconds(),
		Metadata:   maps.Clone(rt.turnMeta),
	}
	out, _, err := o.opts.Middleware.RunAfterTurn(afterCtx, in)
	if err == nil && out.ReplyText != redactedReply {
		updated := rt.redact(out.ReplyText)
		if updated != "" {
			updateLastTurnReply(afterCtx, rt, orchID, updated)
		}
		redactedReply = updated
	}
	return redactedReply, usage, errStr
}

func updateLastTurnReply(ctx context.Context, rt *runtime, orchID, replyText string) {
	if rt.db == nil || rt.turnID == 0 {
		return
	}
	msgs, err := rt.db.Messages(ctx, orchID)
	if err != nil {
		return
	}
	for i := len(msgs) - 1; i >= 0 && msgs[i].ID > rt.turnID; i-- {
		if msgs[i].Role != "assistant" || messageText(msgs[i]) == "" {
			continue
		}
		body, merr := rewriteReplyBlocks(msgs[i], replyText)
		if merr != nil {
			return
		}
		body = rt.redactBytes(body)
		updated, uerr := rt.db.UpdateMessageContent(ctx, msgs[i].ID, body)
		if uerr != nil {
			rt.logErr("update turn reply", uerr)
			return
		}
		if updated.SessionID == "" {
			updated.SessionID = msgs[i].SessionID
		}
		rt.publish(events.MessageUpdated, map[string]any{"message": updated})
		return
	}
}

func rewriteReplyBlocks(m projectstore.Message, replyText string) ([]byte, error) {
	newTextRaw, err := json.Marshal(anthropic.NewTextBlock(replyText))
	if err != nil {
		return nil, err
	}
	var rawBlocks []json.RawMessage
	if len(m.Raw) > 0 && json.Unmarshal(m.Raw, &rawBlocks) == nil {
		out := make([]json.RawMessage, 0, len(rawBlocks)+1)
		replaced := false
		for _, blk := range rawBlocks {
			var hdr struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(blk, &hdr) == nil && hdr.Type == "text" {
				if !replaced {
					out = append(out, newTextRaw)
					replaced = true
				}
				continue
			}
			out = append(out, blk)
		}
		if !replaced {
			out = append(out, newTextRaw)
		}
		return json.Marshal(out)
	}
	out := make([]any, 0, len(m.Content)+1)
	replaced := false
	for _, b := range m.Content {
		if b.Type == "text" {
			if !replaced {
				out = append(out, anthropic.NewTextBlock(replyText))
				replaced = true
			}
			continue
		}
		out = append(out, b)
	}
	if !replaced {
		out = append(out, anthropic.NewTextBlock(replyText))
	}
	return json.Marshal(out)
}

func (rt *runtime) wrapToolMiddleware(reg *tools.Registry, a projectstore.Agent) {
	if rt == nil || rt.o == nil {
		return
	}
	pipe := rt.o.opts.Middleware
	bus := rt.o.opts.EventBus
	if pipe == nil && bus == nil {
		return
	}
	for _, d := range reg.All() {
		toolName := d.Name
		reg.Decorate(toolName, func(next tools.Handler) tools.Handler {
			return func(ctx context.Context, input json.RawMessage) (string, bool, error) {
				src := toolSource(ctx)
				toolUseID := tools.ToolUseID(ctx)
				finalInput := input
				rawIn := normalizeJSONInput(input)

				if pipe != nil && pipe.HasHooks(middleware.HookBeforeToolCall) {
					inCtx := middleware.ToolCallContext{
						ProjectID: rt.pid(),
						SessionID: rt.sessionID,
						AgentID:   a.ID,
						TurnID:    strconv.FormatInt(rt.turnID, 10),
						ToolUseID: toolUseID,
						ToolName:  toolName,
						Input:     rawIn,
						Source:    src,
					}
					outCtx, res, err := pipe.RunBeforeToolCall(ctx, inCtx)
					if ctx.Err() != nil {
						return "", false, ctx.Err()
					}
					if err != nil || res.Action == middleware.ActionAbort || res.Action == middleware.ActionShortCircuit {
						reason := firstString(outCtx.DenyReason, res.Reason)
						if reason == "" && err != nil {
							reason = err.Error()
						}
						if reason == "" {
							reason = "Blocked by tool policy."
						}
						return rt.redact(reason), true, nil
					}
					if len(outCtx.Input) > 0 && json.Valid(outCtx.Input) {
						finalInput = outCtx.Input
						rawIn = outCtx.Input
					}
				}

				start := time.Now()
				out, isErr, err := next(ctx, finalInput)
				if err != nil {
					return "", false, err
				}
				durationMs := time.Since(start).Milliseconds()
				out = rt.redact(out)

				if pipe != nil && pipe.HasHooks(middleware.HookAfterToolCall) {
					afterCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), hookExecTimeout)
					afterIn := middleware.AfterToolCallContext{
						ProjectID:  rt.pid(),
						SessionID:  rt.sessionID,
						AgentID:    a.ID,
						TurnID:     strconv.FormatInt(rt.turnID, 10),
						ToolUseID:  toolUseID,
						ToolName:   toolName,
						Input:      rt.redactBytes(rawIn),
						Output:     out,
						IsError:    isErr,
						DurationMs: durationMs,
						Source:     src,
					}
					afterOut, _, afterErr := pipe.RunAfterToolCall(afterCtx, afterIn)
					cancel()
					if afterErr == nil {
						out = rt.redact(afterOut.Output)
						isErr = afterOut.IsError
					}
				}

				rt.o.emitToolExecuted(rt.pid(), rt.sessionID, rt.turnID, a.ID, toolUseID, toolName, rt.redactJSON(rawIn), isErr, durationMs, src)
				return out, isErr, nil
			}
		})
	}
}

func (rt *runtime) runACPBeforeToolPolicy(ctx context.Context, agentID, toolUseID, toolName string, input json.RawMessage) (bool, string) {
	if rt == nil || rt.o == nil || rt.o.opts.Middleware == nil || !rt.o.opts.Middleware.HasHooks(middleware.HookBeforeToolCall) {
		return true, ""
	}
	inCtx := middleware.ToolCallContext{
		ProjectID:  rt.pid(),
		SessionID:  rt.sessionID,
		AgentID:    agentID,
		TurnID:     strconv.FormatInt(rt.turnID, 10),
		ToolUseID:  toolUseID,
		ToolName:   toolName,
		Input:      normalizeJSONInput(input),
		Source:     "acp",
		PolicyOnly: true,
	}
	outCtx, res, err := rt.o.opts.Middleware.RunBeforeToolCall(ctx, inCtx)
	if err != nil || res.Action == middleware.ActionAbort || res.Action == middleware.ActionShortCircuit {
		reason := firstString(outCtx.DenyReason, res.Reason)
		if reason == "" && err != nil {
			reason = err.Error()
		}
		if reason == "" {
			reason = "Blocked by tool policy."
		}
		return false, rt.redact(reason)
	}
	return true, ""
}

func (rt *runtime) observeACPToolCompleted(ctx context.Context, agentID, toolUseID, toolName string, input json.RawMessage, output string, isErr bool, durationMs int64) {
	if rt == nil || rt.o == nil {
		return
	}
	rawIn := normalizeJSONInput(input)
	safeOut := rt.redact(output)
	if pipe := rt.o.opts.Middleware; pipe != nil && pipe.HasHooks(middleware.HookAfterToolCall) {
		afterCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), hookExecTimeout)
		_, _, _ = pipe.RunAfterToolCall(afterCtx, middleware.AfterToolCallContext{
			ProjectID:  rt.pid(),
			SessionID:  rt.sessionID,
			AgentID:    agentID,
			TurnID:     strconv.FormatInt(rt.turnID, 10),
			ToolUseID:  toolUseID,
			ToolName:   toolName,
			Input:      rt.redactBytes(rawIn),
			Output:     safeOut,
			IsError:    isErr,
			DurationMs: durationMs,
			Source:     "acp",
		})
		cancel()
	}
	rt.o.emitToolExecuted(rt.pid(), rt.sessionID, rt.turnID, agentID, toolUseID, toolName, rt.redactJSON(rawIn), isErr, durationMs, "acp")
}

func (o *Orchestrator) emitToolExecuted(pid, sid string, turnID int64, agentID, toolUseID, toolName string, input any, isErr bool, durationMs int64, src string) {
	o.publishBus(eventbus.TopicToolExecuted, pid, sid, map[string]any{
		"turnId":     turnID,
		"agentId":    agentID,
		"toolUseId":  toolUseID,
		"toolName":   toolName,
		"input":      input,
		"isError":    isErr,
		"durationMs": durationMs,
		"source":     src,
	})
}

func (rt *runtime) redactJSON(raw json.RawMessage) any {
	s := rt.redact(string(raw))
	if s == "" {
		return nil
	}
	if json.Valid([]byte(s)) {
		return json.RawMessage(s)
	}
	return s
}

func normalizeJSONInput(in json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(in))
	if trimmed == "" || trimmed == "null" || !json.Valid([]byte(trimmed)) {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(trimmed)
}

func firstString(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
