package middleware

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// DefaultPriority is used when Registration.Priority is 0.
	DefaultPriority = 100
	// DefaultTimeout is used when Registration.Timeout is <= 0.
	DefaultTimeout = 2 * time.Second
)

// ErrorReporter receives handler errors, timeouts, and panics.
type ErrorReporter func(ownerID, hook string, err error)

// Handler executes a single middleware stage.
type Handler func(context.Context, any) (Result, error)

// Registration binds a handler owned by OwnerID to a named Hook.
type Registration struct {
	OwnerID  string
	Hook     string
	Priority int
	Timeout  time.Duration
	FailMode FailMode
	Handler  Handler
}

// Options configures a Pipeline.
type Options struct {
	ErrorReporter ErrorReporter
}

type entry struct {
	ownerID  string
	hook     string
	priority int
	timeout  time.Duration
	failMode FailMode
	seq      uint64
	handler  Handler
}

// Pipeline executes registered middleware hooks deterministically with timeouts,
// panic isolation, and open/closed failure semantics.
type Pipeline struct {
	mu       sync.RWMutex
	hooks    map[string][]entry
	seq      atomic.Uint64
	reporter atomic.Pointer[ErrorReporter]
}

// NewPipeline creates a middleware Pipeline.
func NewPipeline(opts Options) *Pipeline {
	p := &Pipeline{hooks: make(map[string][]entry)}
	if opts.ErrorReporter != nil {
		p.SetErrorReporter(opts.ErrorReporter)
	}
	return p
}

// SetErrorReporter updates the error callback safely at runtime.
func (p *Pipeline) SetErrorReporter(fn ErrorReporter) {
	if p == nil {
		return
	}
	if fn == nil {
		p.reporter.Store(nil)
		return
	}
	p.reporter.Store(&fn)
}

// Register adds a middleware registration and keeps hook execution order sorted
// by (Priority ASC, OwnerID ASC, registration sequence ASC).
func (p *Pipeline) Register(reg Registration) error {
	if p == nil {
		return errors.New("middleware: nil pipeline")
	}
	if reg.OwnerID == "" {
		return errors.New("middleware: ownerID is required")
	}
	if !ValidHook(reg.Hook) {
		return fmt.Errorf("middleware: invalid hook %q", reg.Hook)
	}
	if reg.Handler == nil {
		return errors.New("middleware: handler is required")
	}
	mode := reg.FailMode
	if mode == "" {
		mode = FailOpen
	}
	if mode != FailOpen && mode != FailClosed {
		return fmt.Errorf("middleware: invalid failMode %q", mode)
	}
	prio := reg.Priority
	if prio == 0 {
		prio = DefaultPriority
	}
	timeout := reg.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}

	e := entry{
		ownerID:  reg.OwnerID,
		hook:     reg.Hook,
		priority: prio,
		timeout:  timeout,
		failMode: mode,
		seq:      p.seq.Add(1),
		handler:  reg.Handler,
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	prev := p.hooks[reg.Hook]
	next := make([]entry, len(prev)+1)
	copy(next, prev)
	next[len(prev)] = e
	slices.SortFunc(next, compareEntries)
	p.hooks[reg.Hook] = next
	return nil
}

// UnregisterOwner atomically removes every registration belonging to ownerID.
func (p *Pipeline) UnregisterOwner(ownerID string) {
	if p == nil || ownerID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for hook, list := range p.hooks {
		filtered := make([]entry, 0, len(list))
		for _, e := range list {
			if e.ownerID != ownerID {
				filtered = append(filtered, e)
			}
		}
		if len(filtered) == 0 {
			delete(p.hooks, hook)
		} else {
			p.hooks[hook] = filtered
		}
	}
}

// HasHooks reports whether at least one handler is registered for hook.
func (p *Pipeline) HasHooks(hook string) bool {
	if p == nil {
		return false
	}
	p.mu.RLock()
	n := len(p.hooks[hook])
	p.mu.RUnlock()
	return n > 0
}

// Run executes all handlers registered for hook in deterministic order.
func (p *Pipeline) Run(ctx context.Context, hook string, payload any) (Result, error) {
	if p == nil {
		return Result{Action: ActionContinue, Payload: payload}, nil
	}
	p.mu.RLock()
	entries := p.hooks[hook]
	p.mu.RUnlock()
	if len(entries) == 0 {
		return Result{Action: ActionContinue, Payload: payload}, nil
	}

	pins := capturePayloadPins(payload)
	current := payload

	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			if e.failMode == FailClosed {
				return Result{Action: ActionAbort, Payload: current, Reason: err.Error()}, err
			}
			return Result{Action: ActionContinue, Payload: current}, err
		}

		hookCtx, cancel := context.WithTimeout(ctx, e.timeout)
		res, err := invokeSafe(hookCtx, e.handler, current)
		cancel()

		if err == nil {
			act := res.Action
			if act == "" {
				act = ActionContinue
			}
			switch act {
			case ActionContinue, ActionShortCircuit, ActionAbort:
			default:
				err = fmt.Errorf("invalid middleware action %q", act)
			}
			res.Action = act
		}

		if err != nil {
			p.reportError(e.ownerID, hook, err)
			if e.failMode == FailClosed {
				return Result{Action: ActionAbort, Payload: current, Reason: err.Error()}, err
			}
			slog.Warn("middleware handler failed (fail-open)", "owner", e.ownerID, "hook", hook, "err", err)
			continue
		}

		if res.Payload != nil {
			current = applyPayloadPins(current, res.Payload, pins)
		}
		if res.Action == ActionShortCircuit || res.Action == ActionAbort {
			return Result{
				Action:   res.Action,
				Payload:  current,
				Response: res.Response,
				Reason:   res.Reason,
			}, nil
		}
	}
	return Result{Action: ActionContinue, Payload: current}, nil
}

func (p *Pipeline) reportError(ownerID, hook string, err error) {
	if ptr := p.reporter.Load(); ptr != nil && *ptr != nil {
		(*ptr)(ownerID, hook, err)
	}
}

func invokeSafe(ctx context.Context, fn Handler, payload any) (res Result, err error) {
	defer func() {
		if r := recover(); r != nil {
			res = Result{}
			err = fmt.Errorf("middleware panic: %v", r)
		}
	}()
	return fn(ctx, payload)
}

func compareEntries(a, b entry) int {
	if c := cmp.Compare(a.priority, b.priority); c != 0 {
		return c
	}
	if c := cmp.Compare(a.ownerID, b.ownerID); c != 0 {
		return c
	}
	return cmp.Compare(a.seq, b.seq)
}

type payloadPins struct {
	orig any
}

func capturePayloadPins(payload any) payloadPins {
	switch v := payload.(type) {
	case HTTPRequestContext:
		return payloadPins{orig: v}
	case *HTTPRequestContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	case HTTPResponseContext:
		return payloadPins{orig: v}
	case *HTTPResponseContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	case RPCContext:
		return payloadPins{orig: v}
	case *RPCContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	case TurnContext:
		return payloadPins{orig: v}
	case *TurnContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	case AfterTurnContext:
		return payloadPins{orig: v}
	case *AfterTurnContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	case ToolCallContext:
		v.Input = slices.Clone(v.Input)
		return payloadPins{orig: v}
	case *ToolCallContext:
		if v != nil {
			cp := *v
			cp.Input = slices.Clone(v.Input)
			return payloadPins{orig: cp}
		}
	case AfterToolCallContext:
		return payloadPins{orig: v}
	case *AfterToolCallContext:
		if v != nil {
			return payloadPins{orig: *v}
		}
	}
	return payloadPins{}
}

func applyPayloadPins(current, next any, pins payloadPins) any {
	if pins.orig == nil {
		return next
	}
	switch orig := pins.orig.(type) {
	case HTTPRequestContext:
		v, ok := asValue[HTTPRequestContext](next)
		if !ok {
			return current
		}
		v.Method, v.Path, v.Query, v.RemoteAddr, v.IsRemote = orig.Method, orig.Path, orig.Query, orig.RemoteAddr, orig.IsRemote
		return v
	case HTTPResponseContext:
		v, ok := asValue[HTTPResponseContext](next)
		if !ok {
			return current
		}
		v.Method, v.Path = orig.Method, orig.Path
		return v
	case RPCContext:
		v, ok := asValue[RPCContext](next)
		if !ok {
			return current
		}
		v.ProjectID, v.SessionID, v.Method = orig.ProjectID, orig.SessionID, orig.Method
		return v
	case TurnContext:
		v, ok := asValue[TurnContext](next)
		if !ok {
			return current
		}
		v.ProjectID, v.SessionID, v.AgentID, v.TurnID, v.IsACP = orig.ProjectID, orig.SessionID, orig.AgentID, orig.TurnID, orig.IsACP
		return v
	case AfterTurnContext:
		v, ok := asValue[AfterTurnContext](next)
		if !ok {
			return current
		}
		v.ProjectID, v.SessionID, v.AgentID, v.TurnID, v.Status = orig.ProjectID, orig.SessionID, orig.AgentID, orig.TurnID, orig.Status
		return v
	case ToolCallContext:
		v, ok := asValue[ToolCallContext](next)
		if !ok {
			return current
		}
		v.ProjectID, v.SessionID, v.AgentID, v.TurnID = orig.ProjectID, orig.SessionID, orig.AgentID, orig.TurnID
		v.ToolUseID, v.ToolName, v.Source, v.PolicyOnly = orig.ToolUseID, orig.ToolName, orig.Source, orig.PolicyOnly
		v.Enforcement, v.Identity, v.Mode = orig.Enforcement, orig.Identity, orig.Mode
		if orig.PolicyOnly {
			v.Input = slices.Clone(orig.Input)
		}
		return v
	case AfterToolCallContext:
		v, ok := asValue[AfterToolCallContext](next)
		if !ok {
			return current
		}
		v.ProjectID, v.SessionID, v.AgentID, v.TurnID = orig.ProjectID, orig.SessionID, orig.AgentID, orig.TurnID
		v.ToolUseID, v.ToolName, v.Source = orig.ToolUseID, orig.ToolName, orig.Source
		v.Enforcement, v.Identity, v.Mode = orig.Enforcement, orig.Identity, orig.Mode
		return v
	}
	return next
}

func asValue[T any](v any) (T, bool) {
	switch typed := v.(type) {
	case T:
		return typed, true
	case *T:
		if typed != nil {
			return *typed, true
		}
	}
	var zero T
	return zero, false
}
