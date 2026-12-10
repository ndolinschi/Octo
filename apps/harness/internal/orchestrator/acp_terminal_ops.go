package orchestrator

import (
	"context"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

// TerminalWaitForExit implements acp.TerminalHandler.
func (s *acpSession) TerminalWaitForExit(ctx context.Context, req acp.TerminalIDParams) (acp.TerminalExitStatus, error) {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return acp.TerminalExitStatus{}, err
	}
	select {
	case <-term.done:
	case <-ctx.Done():
		if term.pid > 0 {
			proctree.KillSession(term.pid, acpTerminalKillGrace)
		}
		return acp.TerminalExitStatus{}, ctx.Err()
	}
	s.ensureTerminalAfterHooks(ctx, term)
	term.mu.Lock()
	defer term.mu.Unlock()
	if term.exitStatus == nil {
		return acp.TerminalExitStatus{}, nil
	}
	return *term.exitStatus, nil
}

// TerminalOutput implements acp.TerminalHandler, applying secret redaction and
// FULL afterToolCall output transforms once the command finishes.
func (s *acpSession) TerminalOutput(ctx context.Context, req acp.TerminalIDParams) (acp.TerminalOutputResult, error) {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return acp.TerminalOutputResult{}, err
	}
	select {
	case <-term.done:
		s.ensureTerminalAfterHooks(ctx, term)
		term.mu.Lock()
		defer term.mu.Unlock()
		var st *acp.TerminalExitStatus
		if term.exitStatus != nil {
			cp := *term.exitStatus
			st = &cp
		}
		return acp.TerminalOutputResult{
			Output:     term.finalOutput,
			Truncated:  term.truncated,
			ExitStatus: st,
		}, nil
	default:
		term.mu.Lock()
		raw := term.buf.String()
		trunc := term.truncated
		term.mu.Unlock()
		return acp.TerminalOutputResult{
			Output:    s.rt.redact(raw),
			Truncated: trunc,
		}, nil
	}
}

// TerminalKill implements acp.TerminalHandler.
func (s *acpSession) TerminalKill(_ context.Context, req acp.TerminalIDParams) error {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return err
	}
	if term.pid > 0 {
		proctree.KillSession(term.pid, acpTerminalKillGrace)
	}
	return nil
}

// TerminalRelease implements acp.TerminalHandler.
func (s *acpSession) TerminalRelease(ctx context.Context, req acp.TerminalIDParams) error {
	s.mu.Lock()
	term := s.terminals[req.TerminalID]
	delete(s.terminals, req.TerminalID)
	s.mu.Unlock()
	if term == nil {
		return nil
	}
	select {
	case <-term.done:
		s.ensureTerminalAfterHooks(ctx, term)
	default:
		if term.pid > 0 {
			proctree.KillSession(term.pid, acpTerminalKillGrace)
		}
	}
	return nil
}

func (s *acpSession) ensureTerminalAfterHooks(ctx context.Context, term *acpTerminal) {
	term.afterOnce.Do(func() {
		term.mu.Lock()
		var rawOut string
		isErr := false
		if term.shortCirc {
			rawOut = term.shortOut
			isErr = term.shortIsErr
		} else {
			rawOut = term.buf.String()
			if term.exitStatus != nil && term.exitStatus.ExitCode != nil && *term.exitStatus.ExitCode != 0 {
				isErr = true
			}
		}
		term.mu.Unlock()

		dur := time.Since(term.startedAt).Milliseconds()
		inv := s.rt.toolInvoker(s.agentID)
		callReq := middleware.ToolCallRequest{
			ToolUseID:   term.id,
			Source:      "acp_terminal",
			Enforcement: middleware.EnforcementFull,
			Identity:    term.identity,
			Input:       term.inputJSON,
		}
		finalOut, finalErr := inv.runAfter(ctx, callReq, term.identity, term.inputJSON, rawOut, isErr, dur)

		term.mu.Lock()
		term.finalOutput = finalOut
		term.finalIsErr = finalErr
		term.mu.Unlock()
	})
}
