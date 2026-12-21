// Package toolguard holds a bounded in-memory history of blocked tool calls for the UI.
package toolguard

import (
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

// Source identifies where a block was decided (wire contract).
type Source string

const (
	SourceToolPipeline   Source = "tool_pipeline"
	SourceACPBeforeTool  Source = "acp_before_tool"
	SourceApproval       Source = "approval"
	SourceHTTPMiddleware Source = "http_middleware"
	SourceBoundaryCheck  Source = "boundary_check"
	DefaultMaxBlocked           = 256
)

// Call is one blocked tool invocation (newest-first in List).
type Call struct {
	ID          string `json:"id"`
	Timestamp   string `json:"timestamp"`
	Tool        string `json:"tool"`
	ArgsPreview string `json:"argsPreview,omitempty"`
	Reason      string `json:"reason"`
	RuleID      string `json:"ruleId,omitempty"`
	PluginID    string `json:"pluginId,omitempty"`
	SessionID   string `json:"sessionId,omitempty"`
	ProjectID   string `json:"projectId,omitempty"`
	Source      Source `json:"source,omitempty"`
}

// Store is a per-process ring buffer keyed by insertion order (newest first).
type Store struct {
	mu    sync.RWMutex
	max   int
	items []Call
	byID  map[string]struct{}
	now   func() time.Time
}

// New creates a store that keeps at most max items (<=0 uses DefaultMaxBlocked).
func New(max int) *Store {
	if max <= 0 {
		max = DefaultMaxBlocked
	}
	return &Store{max: max, byID: make(map[string]struct{}), now: time.Now}
}

// Record prepends c when its id is new; duplicate ids are ignored. Returns the call as stored (with id and timestamp).
func (s *Store) Record(c Call) Call {
	if s == nil {
		return c
	}
	if c.ID == "" {
		c.ID = newBlockedID()
	}
	if c.Timestamp == "" {
		c.Timestamp = s.now().UTC().Format(time.RFC3339)
	}
	if c.Reason == "" {
		c.Reason = "Blocked by tool policy."
	}
	c.Tool = truncateRunes(c.Tool, 128)
	c.ArgsPreview = truncateRunes(c.ArgsPreview, 280)
	c.Reason = truncateRunes(c.Reason, 1024)
	c.RuleID = truncateRunes(c.RuleID, 128)
	c.PluginID = truncateRunes(c.PluginID, 128)
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.byID[c.ID]; ok {
		return c
	}
	s.byID[c.ID] = struct{}{}
	s.items = append([]Call{c}, s.items...)
	if len(s.items) > s.max {
		for _, dropped := range s.items[s.max:] {
			delete(s.byID, dropped.ID)
		}
		s.items = s.items[:s.max]
	}
	return c
}

// List returns matching items newest first and the count before limit.
func (s *Store) List(projectID, sessionID string, limit int) ([]Call, int) {
	if s == nil {
		return make([]Call, 0), 0
	}
	if limit <= 0 {
		limit = 50
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Call, 0)
	total := 0
	for _, c := range s.items {
		if projectID != "" && (c.ProjectID == "" || c.ProjectID != projectID) {
			continue
		}
		if sessionID != "" && (c.SessionID == "" || c.SessionID != sessionID) {
			continue
		}
		total++
		if len(out) < limit {
			out = append(out, c)
		}
	}
	return out, total
}

func newBlockedID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "blocked_unknown"
	}
	return "blocked_" + hex.EncodeToString(raw[:])
}

// MapRuntimeSource maps harness-internal tool source strings to the wire enum.
func MapRuntimeSource(src string) Source {
	switch src {
	case "acp", "acp_terminal", "acp_fs":
		return SourceACPBeforeTool
	case "approval", "session_permission":
		return SourceApproval
	case "http", "browser":
		return SourceHTTPMiddleware
	case "boundary", "confinement":
		return SourceBoundaryCheck
	default:
		return SourceToolPipeline
	}
}
