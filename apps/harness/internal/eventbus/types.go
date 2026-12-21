// Package eventbus provides a typed, non-blocking publish/subscribe bus for
// harness domain events and extension events.
package eventbus

import "time"

// DefaultBuffer is the per-subscriber channel capacity when a caller specifies
// buffer <= 0.
const DefaultBuffer = 256

// Core domain and plugin lifecycle topic names.
const (
	TopicPluginInstalled     = "plugin.installed"
	TopicPluginActivated     = "plugin.activated"
	TopicPluginDeactivated   = "plugin.deactivated"
	TopicPluginUninstalled   = "plugin.uninstalled"
	TopicPluginError         = "plugin.error"
	TopicPluginConfigUpdated = "plugin.config.updated"

	TopicSessionCreated     = "session.created"
	TopicSessionModeChanged = "session.mode.changed"
	TopicModesUpdated       = "modes.updated"
	TopicTurnStarted        = "harness.turn.started"
	TopicStreamChunk        = "harness.stream.chunk"
	TopicToolExecuted       = "harness.tool.executed"
	TopicToolBlocked        = "harness.tool.blocked"
	TopicTurnCompleted      = "harness.turn.completed"
)

// Envelope is the canonical wire and in-memory wrapper for every event
// published on the bus.
type Envelope struct {
	EventID       string    `json:"eventId"`
	Seq           int64     `json:"seq"`
	Type          string    `json:"type"`
	Source        string    `json:"source"`
	Timestamp     time.Time `json:"timestamp"`
	CorrelationID string    `json:"correlationId,omitempty"`
	ProjectID     string    `json:"projectId,omitempty"`
	SessionID     string    `json:"sessionId,omitempty"`
	Payload       any       `json:"payload,omitempty"`
}
