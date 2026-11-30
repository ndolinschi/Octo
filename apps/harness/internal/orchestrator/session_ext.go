package orchestrator

import (
	"context"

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
