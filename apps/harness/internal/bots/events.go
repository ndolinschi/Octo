package bots

import (
	"encoding/json"
	"log/slog"
	"sync"
)

// Bot SSE event types matching docs/bots.md and @octo/agent-client BotEvent.
const (
	EventBotUpdated      = "bot.updated"
	EventBotDeleted      = "bot.deleted"
	EventRoutineUpdated  = "routine.updated"
	EventRoutineRun      = "routine.run"
	EventHandoffUpdated  = "handoff.updated"
	EventLibraryUpdated  = "library.updated"
	EventComputerStatus  = "computer.status"
	EventSettingsUpdated = "settings.updated"
)

const eventSubBuffer = 512

// BotEvent is one serialized event ready for SSE delivery.
// Data is a JSON object containing "type", "seq", and the event-specific payload fields.
type BotEvent struct {
	Seq  int64
	Type string
	Data []byte
}

// EventHub fans Bots domain events out to SSE subscribers with a monotonically
// increasing sequence number. Slow subscribers whose buffer overflows are closed.
type EventHub struct {
	mu     sync.Mutex
	seq    int64
	subs   map[chan BotEvent]struct{}
	closed bool
}

// NewEventHub creates a new thread-safe Bots event fan-out hub.
func NewEventHub() *EventHub {
	return &EventHub{subs: make(map[chan BotEvent]struct{})}
}

// Publish stamps a monotonic seq onto fields, marshals the JSON payload, and fans out
// to all active subscribers without blocking.
func (h *EventHub) Publish(typ string, fields map[string]any) BotEvent {
	if h == nil {
		return BotEvent{}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return BotEvent{}
	}
	h.seq++
	if len(h.subs) == 0 {
		return BotEvent{Seq: h.seq, Type: typ}
	}
	payload := make(map[string]any, len(fields)+2)
	for k, v := range fields {
		payload[k] = v
	}
	payload["type"] = typ
	payload["seq"] = h.seq
	data, err := json.Marshal(payload)
	if err != nil {
		slog.Error("bots event marshal failed", "type", typ, "err", err)
		return BotEvent{}
	}
	ev := BotEvent{Seq: h.seq, Type: typ, Data: data}
	for ch := range h.subs {
		select {
		case ch <- ev:
		default:
			delete(h.subs, ch)
			close(ch)
		}
	}
	return ev
}

// Subscribe returns a channel of future BotEvents and an idempotent cancel function.
// The channel is closed when cancel is invoked, the hub closes, or the subscriber lags.
func (h *EventHub) Subscribe() (<-chan BotEvent, func()) {
	ch := make(chan BotEvent, eventSubBuffer)
	if h == nil {
		close(ch)
		return ch, func() {}
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		close(ch)
		return ch, func() {}
	}
	h.subs[ch] = struct{}{}
	h.mu.Unlock()

	cancel := func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if _, ok := h.subs[ch]; ok {
			delete(h.subs, ch)
			close(ch)
		}
	}
	return ch, cancel
}

// Close closes all active subscriber channels and prevents further publishes.
func (h *EventHub) Close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for ch := range h.subs {
		delete(h.subs, ch)
		close(ch)
	}
}

func (h *EventHub) PublishBotUpdated(bot Bot) {
	h.Publish(EventBotUpdated, map[string]any{"bot": bot})
}

func (h *EventHub) PublishBotDeleted(botID string) {
	h.Publish(EventBotDeleted, map[string]any{"bot_id": botID})
}

func (h *EventHub) PublishRoutineUpdated(routine BotRoutine) {
	h.Publish(EventRoutineUpdated, map[string]any{"routine": routine})
}

func (h *EventHub) PublishRoutineDeleted(botID, routineID string) {
	h.Publish(EventRoutineUpdated, map[string]any{
		"bot_id":     botID,
		"routine_id": routineID,
		"deleted":    true,
	})
}

func (h *EventHub) PublishRoutineRun(run BotRoutineRun) {
	h.Publish(EventRoutineRun, map[string]any{"run": run})
}

func (h *EventHub) PublishHandoffUpdated(handoff BotHandoff) {
	h.Publish(EventHandoffUpdated, map[string]any{"handoff": handoff})
}

func (h *EventHub) PublishLibraryUpdated(item BotLibraryItem) {
	h.Publish(EventLibraryUpdated, map[string]any{"item": item})
}

func (h *EventHub) PublishLibraryDeleted(botID, itemID string) {
	h.Publish(EventLibraryUpdated, map[string]any{
		"bot_id":  botID,
		"item_id": itemID,
		"deleted": true,
	})
}

func (h *EventHub) PublishComputerStatus(status ComputerStatus) {
	h.Publish(EventComputerStatus, map[string]any{"computer": status})
}

func (h *EventHub) PublishSettingsUpdated(settings BotsSettings) {
	h.Publish(EventSettingsUpdated, map[string]any{"settings": settings})
}
