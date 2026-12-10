package orchestrator

import (
	"context"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/activity"
)

func (s *acpSession) finishToolLocked(ctx context.Context, up acp.ToolCallUpdate) *acpNativeCompleted {
	text := flattenContent(up.Content)
	if text == "" {
		text = string(up.Status)
	}
	isErr := up.Status == acp.ToolFailed
	if _, isMCP := s.mapped[up.ID]; isMCP {
		s.resultLocked(ctx, up.ID, text, isErr)
		return nil
	}
	delete(s.open, up.ID)
	var dur int64
	if st, ok := s.toolStartedAt[up.ID]; ok {
		dur = time.Since(st).Milliseconds()
		delete(s.toolStartedAt, up.ID)
	}
	call := s.calls[up.ID]
	name := s.toolName[up.ID]
	if name == "" {
		name = firstNonEmpty(call.Kind, call.Title, toolNameFallback)
	}
	if len(s.open) == 0 {
		s.rt.activity(s.agentID, activity.Thinking, "Thinking", "")
	}
	return &acpNativeCompleted{
		id:         up.ID,
		acpKind:    call.Kind,
		name:       name,
		input:      acpToolInputJSON(call),
		output:     text,
		isErr:      isErr,
		durationMs: dur,
	}
}

// completeNativeTool runs display-only afterToolCall hooks BEFORE persisting
// and publishing the tool_result row so redacted/replaced output is stored and
// shown in the UI.
func (s *acpSession) completeNativeTool(ctx context.Context, item acpNativeCompleted) {
	finalText, finalErr := s.rt.observeACPToolCompleted(ctx, s.agentID, item.id, item.acpKind, item.name, item.input, item.output, item.isErr, item.durationMs)
	s.persist(ctx, "user", anthropic.NewUserMessage(anthropic.NewToolResultBlock(item.id, s.rt.o.opts.Limits.CapResult(finalText), finalErr)))
	s.sink.ToolFinished(item.id, finalErr)
}

func (s *acpSession) resultLocked(ctx context.Context, id, text string, isErr bool) {
	delete(s.open, id)
	s.persist(ctx, "user", anthropic.NewUserMessage(anthropic.NewToolResultBlock(id, s.rt.o.opts.Limits.CapResult(text), isErr)))
	s.sink.ToolFinished(id, isErr)
	if len(s.open) == 0 {
		s.rt.activity(s.agentID, activity.Thinking, "Thinking", "")
	}
	if _, isMCP := s.mapped[id]; !isMCP {
		var dur int64
		if st, ok := s.toolStartedAt[id]; ok {
			dur = time.Since(st).Milliseconds()
			delete(s.toolStartedAt, id)
		}
		call := s.calls[id]
		name := s.toolName[id]
		if name == "" {
			name = firstNonEmpty(call.Kind, call.Title, toolNameFallback)
		}
		s.completedNative = append(s.completedNative, acpNativeCompleted{
			id:         id,
			acpKind:    call.Kind,
			name:       name,
			input:      acpToolInputJSON(call),
			output:     text,
			isErr:      isErr,
			durationMs: dur,
		})
	}
}

func (s *acpSession) drainObservedLocked() []acpNativeCompleted {
	if len(s.completedNative) == 0 {
		return nil
	}
	out := s.completedNative
	s.completedNative = nil
	return out
}

func (s *acpSession) flushObservedTools(ctx context.Context, obs []acpNativeCompleted) {
	for _, item := range obs {
		_, _ = s.rt.observeACPToolCompleted(ctx, s.agentID, item.id, item.acpKind, item.name, item.input, item.output, item.isErr, item.durationMs)
	}
}
