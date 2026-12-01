package orchestrator

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

// SessionExtension allows higher-level domains (such as Bots) to extend
// specific project sessions with additional tools, system prompt sections,
// and memory write confinement without introducing package cycles.
type SessionExtension interface {
	// ExtraTools returns additional tools registered for the orchestrator
	// (built-in and ACP MCP) during turns of (projectID, sessionID).
	ExtraTools(projectID, sessionID string) []tools.Def

	// ExtraPrompt returns an optional markdown/text section appended to the
	// orchestrator system prompt (and ACP briefing) for (projectID, sessionID).
	ExtraPrompt(ctx context.Context, projectID, sessionID string) string

	// CheckMemoryWrite validates whether a session is allowed to create, edit,
	// delete, or rename the given memory path. Returning a non-nil error rejects
	// the tool call cleanly before any approval card or write occurs.
	CheckMemoryWrite(ctx context.Context, projectID, sessionID, path string) error
}

// WithSessionExtension returns an Options mutator that installs ext.
func WithSessionExtension(ext SessionExtension) func(*Options) {
	return func(o *Options) {
		if o != nil {
			o.SessionExt = ext
		}
	}
}

// SetSessionExtension installs or replaces the session extension after
// Orchestrator construction (useful when the extension depends on project.Service).
func (o *Orchestrator) SetSessionExtension(ext SessionExtension) {
	o.sessionExtMu.Lock()
	o.sessionExt = ext
	o.sessionExtMu.Unlock()
}

func (o *Orchestrator) sessionExtension() SessionExtension {
	if o == nil {
		return nil
	}
	o.sessionExtMu.RLock()
	ext := o.sessionExt
	o.sessionExtMu.RUnlock()
	if ext != nil {
		return ext
	}
	return o.opts.SessionExt
}

// TurnInfo describes the turn a session-extension tool or policy hook runs in.
type TurnInfo struct {
	ProjectID string
	SessionID string
	// TurnID is the id of the user message that started the turn (0 outside a turn).
	TurnID int64
	// Mode is the turn's mode (ask, plan, agent, autopilot).
	Mode string
	// Request is the text of the user message that started the turn.
	Request string
}

// ReadOnly reports whether the turn runs in a read-only mode (ask or plan).
func (t TurnInfo) ReadOnly() bool {
	return t.Mode == projectstore.ModeAsk || t.Mode == projectstore.ModePlan
}

// SessionToolPolicy is optionally implemented by a SessionExtension to say
// which of its ExtraTools may run in a read-only (ask or plan) turn. Every
// other extension tool is refused in those modes (fail closed), so a tool
// added later is read-only safe only when the extension says so.
type SessionToolPolicy interface {
	AllowInReadOnly(ctx context.Context, turn TurnInfo, tool string) bool
}

// SessionAccessPolicy is optionally implemented by a SessionExtension to
// narrow (or set) the access mode of a session's turn: the result replaces the
// project's access mode for approvals of that turn ("" keeps the project's).
type SessionAccessPolicy interface {
	SessionAccess(ctx context.Context, turn TurnInfo, projectAccess string) string
}

type turnInfoKey struct{}

// ContextWithTurn returns ctx carrying turn (extension tool handlers receive it).
func ContextWithTurn(ctx context.Context, turn TurnInfo) context.Context {
	return context.WithValue(ctx, turnInfoKey{}, turn)
}

// TurnFromContext returns the turn an extension tool call runs in.
func TurnFromContext(ctx context.Context) (TurnInfo, bool) {
	t, ok := ctx.Value(turnInfoKey{}).(TurnInfo)
	return t, ok
}

func (rt *runtime) turnInfo() TurnInfo {
	return TurnInfo{ProjectID: rt.pid(), SessionID: rt.sessionID, TurnID: rt.turnID, Mode: rt.mode, Request: rt.request}
}

// extTool wraps a session-extension tool: its handler gets the turn in its
// context, and in a read-only turn it is refused unless the extension's
// SessionToolPolicy allows it (F3: bot tools such as update_bot_config or
// delegate_to_bot used to run in Ask and Plan).
func (rt *runtime) extTool(ext SessionExtension, d tools.Def) tools.Def {
	next := d.Handle
	policy, _ := ext.(SessionToolPolicy)
	name := d.Name
	d.Handle = func(ctx context.Context, input json.RawMessage) (string, bool, error) {
		turn := rt.turnInfo()
		ctx = ContextWithTurn(ctx, turn)
		if turn.ReadOnly() && (policy == nil || !policy.AllowInReadOnly(ctx, turn, name)) {
			return rt.modeRefusal("the " + name + " tool"), true, nil
		}
		return next(ctx, input)
	}
	return d
}

// sessionAccess applies the extension's SessionAccessPolicy (if any) to the
// project's access mode for this turn.
func (rt *runtime) sessionAccess(ctx context.Context, projectAccess string) string {
	ext := rt.o.sessionExtension()
	if ext == nil {
		return projectAccess
	}
	policy, ok := ext.(SessionAccessPolicy)
	if !ok {
		return projectAccess
	}
	if got := policy.SessionAccess(ctx, rt.turnInfo(), projectAccess); got != "" {
		return got
	}
	return projectAccess
}

// SessionSubmitPolicy is optionally implemented by a SessionExtension to
// refuse new turns on a session (a disabled bot, or Bots turned off) on the
// server, whichever API the message came through.
type SessionSubmitPolicy interface {
	CheckSubmit(ctx context.Context, projectID, sessionID string) error
}

// SubmitRefusedError is returned when a SessionSubmitPolicy refuses a turn.
type SubmitRefusedError struct {
	Reason string
	Err    error
}

func (e *SubmitRefusedError) Error() string { return e.Reason }
func (e *SubmitRefusedError) Unwrap() error { return e.Err }

// checkSubmit runs the extension's SessionSubmitPolicy for (pid, sid).
func (o *Orchestrator) checkSubmit(ctx context.Context, pid, sid string) error {
	ext := o.sessionExtension()
	if ext == nil {
		return nil
	}
	policy, ok := ext.(SessionSubmitPolicy)
	if !ok {
		return nil
	}
	if err := policy.CheckSubmit(ctx, pid, sid); err != nil {
		var refused *SubmitRefusedError
		if errors.As(err, &refused) {
			return refused
		}
		return &SubmitRefusedError{Reason: err.Error(), Err: err}
	}
	return nil
}
