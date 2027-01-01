package codemode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"modernc.org/quickjs"
)

type execState struct {
	ctx      context.Context
	vm       *quickjs.VM
	lim      Limits
	plan     bindingPlan
	invoker  ToolInvoker
	recorder *callRecorder

	mu        sync.Mutex
	calls     int
	logs      []string
	logBytes  int
	truncated bool
	limitErr  error
	fatalErr  error
}

func (s *execState) hostCall(args []any) (any, error) {
	if err := s.ctx.Err(); err != nil {
		s.vm.Interrupt()
		return nil, err
	}
	if len(args) < 1 {
		return nil, errors.New("missing binding id")
	}
	bindID, ok := args[0].(string)
	if !ok {
		return nil, errors.New("invalid binding id")
	}
	entry, ok := s.plan.entries[bindID]
	if !ok {
		return nil, fmt.Errorf("tool binding %q is not enabled", bindID)
	}

	s.mu.Lock()
	if s.calls >= s.lim.MaxCalls {
		s.limitErr = fmt.Errorf("%w (max %d calls)", ErrMaxCalls, s.lim.MaxCalls)
		s.mu.Unlock()
		if s.recorder != nil {
			seq := s.recorder.begin(bindingMethodName(entry), nil)
			s.recorder.finish(seq, ToolOutcome{}, s.limitErr)
		}
		return nil, s.limitErr
	}
	s.calls++
	s.mu.Unlock()

	rawArgs := "{}"
	if len(args) >= 2 {
		if str, ok := args[1].(string); ok {
			rawArgs = str
		}
	}
	input := normalizeArgsJSON(rawArgs)
	path, command := ExtractPathCommand(entry.rawName, input)
	if s.invoker == nil {
		err := errors.New("tool invoker unavailable")
		if s.recorder != nil {
			seq := s.recorder.begin(bindingMethodName(entry), input)
			s.recorder.finish(seq, ToolOutcome{}, err)
		}
		return nil, err
	}

	var seq int
	if s.recorder != nil {
		seq = s.recorder.begin(bindingMethodName(entry), input)
	}

	out, err := s.invoker.Invoke(s.ctx, ToolInvocation{
		RawName:  entry.rawName,
		ToolKind: entry.toolKind,
		Path:     path,
		Command:  command,
		PluginID: entry.pluginID,
		ToolName: entry.toolName,
		Input:    input,
		Source:   "codemode",
	})
	if s.recorder != nil {
		s.recorder.finish(seq, out, err)
	}
	if err != nil {
		s.mu.Lock()
		if s.fatalErr == nil {
			s.fatalErr = err
		}
		s.mu.Unlock()
		s.vm.Interrupt()
		return nil, err
	}
	if out.IsError {
		msg := strings.TrimSpace(out.Output)
		if msg == "" {
			msg = "tool call failed"
		}
		if blocked, reason := inferBlockedFromOutput(true, msg); blocked && !out.Blocked {
			out.Blocked = true
			out.BlockReason = reason
		}
		return nil, errors.New(msg)
	}
	tag := "s"
	if out.IsJSON || entry.jsonResult {
		if json.Valid([]byte(strings.TrimSpace(out.Output))) {
			tag = "j"
		}
	}
	return tag + out.Output, nil
}

func (s *execState) hostLog(args []any) (any, error) {
	if len(args) < 2 {
		return nil, nil
	}
	level, _ := args[0].(string)
	msg, _ := args[1].(string)
	line := msg
	if level == "warn" || level == "error" {
		line = "[" + level + "] " + msg
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.logs) >= s.lim.MaxLogEntries || s.logBytes >= s.lim.MaxOutputBytes {
		s.truncated = true
		return nil, nil
	}
	rem := s.lim.MaxOutputBytes - s.logBytes
	if len(line) > rem {
		line = clipUTF8(line, rem)
		s.truncated = true
	}
	s.logs = append(s.logs, line)
	s.logBytes += len(line) + 1
	return nil, nil
}

func (s *execState) drainPending(deadline time.Time) error {
	if err := s.ctx.Err(); err != nil {
		return err
	}
	rem := time.Until(deadline)
	if rem <= 0 {
		return context.DeadlineExceeded
	}
	_ = s.vm.SetEvalTimeout(rem)
	_, err := s.vm.ExecutePendingJobs()
	return err
}

func (s *execState) result(val string) ExecResult {
	if s.recorder != nil {
		reason := CallOutcomeInFlight
		detail := "script finished before call completed"
		if err := s.ctx.Err(); err != nil {
			reason = CallOutcomeCancelled
			detail = err.Error()
		}
		s.recorder.flushInFlight(reason, detail)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	logs := make([]string, len(s.logs))
	copy(logs, s.logs)
	out := ExecResult{
		Value:     val,
		Logs:      logs,
		Truncated: s.truncated,
		Calls:     s.calls,
	}
	if s.recorder != nil {
		out.APICallLog = s.recorder.snapshot()
	}
	return out
}

func (s *execState) classifyErr(err error, parentCtx, execCtx context.Context, timeout time.Duration) error {
	if s.fatalErr != nil {
		return s.fatalErr
	}
	if s.limitErr != nil {
		return s.limitErr
	}
	if parentErr := parentCtx.Err(); parentErr != nil {
		return parentErr
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(execCtx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%w (after %s)", ErrTimeout, timeout)
	}
	return classifyRejectedMessage(err.Error(), timeout)
}

func classifyRejectedMessage(msg string, timeout time.Duration) error {
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "out of memory") || lower == "oom":
		return fmt.Errorf("%w: %s", ErrMemoryLimit, msg)
	case strings.Contains(lower, "stack overflow") || strings.Contains(lower, "maximum call stack"):
		return fmt.Errorf("%w: %s", ErrStackOverflow, msg)
	case strings.Contains(lower, "interrupted"):
		return fmt.Errorf("%w (after %s)", ErrTimeout, timeout)
	default:
		return fmt.Errorf("%w: %s", ErrRuntime, msg)
	}
}

func serializeReturnValue(v quickjs.Value, maxBytes int) string {
	if v.IsUndefined() {
		return ""
	}
	if raw, err := v.MarshalJSON(); err == nil && len(raw) > 0 {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return s
		}
		if len(raw) > maxBytes+1024 {
			return clipUTF8(string(raw), maxBytes+1024)
		}
		return string(raw)
	}
	if anyVal, err := v.Any(); err == nil && anyVal != nil {
		return fmt.Sprint(anyVal)
	}
	return ""
}

func formatRejectedValue(v quickjs.Value) string {
	if qe := quickjs.ErrorFromValue(v); qe != nil {
		if qe.Name != "" && qe.Message != "" {
			return qe.Name + ": " + qe.Message
		}
		if qe.Message != "" {
			return qe.Message
		}
	}
	if anyVal, err := v.Any(); err == nil && anyVal != nil {
		return fmt.Sprint(anyVal)
	}
	return "unhandled promise rejection"
}

func clipUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 0 {
		return ""
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
