package bots

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
)

// Event types Bots raises for event routines (F4). An event routine's
// event_filter names one in "event_type" and may match the attributes below
// exactly ("*" matches any non-empty value).
const (
	// EventBotTurnFinished: a bot finished a turn. Attrs: bot (slug), bot_id.
	EventBotTurnFinished = "bot.turn_finished"
	// EventHandoffCreated: a bot delegated a handoff. Attrs: from_bot, to_bot (slugs), handoff_id.
	EventHandoffCreated = "handoff.created"
	// EventHandoffCompleted: a handoff was completed. Attrs: from_bot, to_bot (slugs), handoff_id.
	EventHandoffCompleted = "handoff.completed"
)

// SupportedEventTypes lists the event types an event routine can listen for.
func SupportedEventTypes() []string {
	out := []string{EventBotTurnFinished, EventHandoffCreated, EventHandoffCompleted}
	sort.Strings(out)
	return out
}

func supportedEventType(t string) bool {
	switch t {
	case EventBotTurnFinished, EventHandoffCreated, EventHandoffCompleted:
		return true
	}
	return false
}

// validateEventFilter makes sure an event routine can ever fire: its filter
// names a supported event_type.
func validateEventFilter(filter map[string]string) error {
	t := strings.TrimSpace(filter["event_type"])
	if t == "" {
		return fmt.Errorf("%w: event routines need event_filter.event_type (one of %s)", ErrInvalid, strings.Join(SupportedEventTypes(), ", "))
	}
	if !supportedEventType(t) {
		return fmt.Errorf("%w: unsupported event_type %q (one of %s)", ErrInvalid, t, strings.Join(SupportedEventTypes(), ", "))
	}
	return nil
}

// raiseEvent dispatches the event routines matching eventType/attrs. A bot's
// own events never start its own routines (sourceBotID), so a routine cannot
// re-trigger itself; the scheduler's hourly limits cap longer cycles.
func (s *Service) raiseEvent(ctx context.Context, eventType, sourceBotID string, attrs map[string]string) {
	s.watchMu.Lock()
	stopped := s.watchStopped
	s.watchMu.Unlock()
	if stopped || ctx.Err() != nil {
		return
	}
	if attrs == nil {
		attrs = map[string]string{}
	}
	attrs[scheduler.EventAttrSourceBotID] = sourceBotID
	if _, err := s.MatchEvent(ctx, eventType, attrs); err != nil {
		s.logger.Debug("dispatch event routines failed", "event_type", eventType, "err", err)
	}
}
