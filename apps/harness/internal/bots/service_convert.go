package bots

// Service methods: conversions between the store, scheduler and computer types.

import (
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func toComputerStatus(st computer.Status) ComputerStatus {
	active := st.ActiveBots
	if active == nil {
		active = []string{}
	}
	return ComputerStatus{
		BackendKind:   st.BackendKind,
		State:         ComputerState(st.State),
		WorkspacePath: st.WorkspacePath,
		HostProjectID: st.HostProjectID,
		ActiveBots:    active,
		ActiveProcs:   st.ActiveProcs,
		DiskUsedBytes: st.DiskUsedBytes,
		LastActiveAt:  st.LastActiveAt,
		Error:         st.Error,
	}
}

func mapSessionState(state string) BotState {
	switch state {
	case projectstore.SessionWorking:
		return StateWorking
	case projectstore.SessionWaiting:
		return StateWaiting
	case projectstore.SessionQueued:
		return StateQueued
	case projectstore.SessionFailed:
		return StateFailed
	case projectstore.SessionStopped:
		return StateStopped
	default:
		return StateIdle
	}
}

func toSchedulerRoutine(r BotRoutine) scheduler.RoutineRecord {
	rec := scheduler.RoutineRecord{
		ID:               r.ID,
		BotID:            r.BotID,
		Name:             r.Name,
		Instruction:      r.Instruction,
		SkillID:          r.SkillID,
		TriggerKind:      scheduler.TriggerKind(r.TriggerKind),
		CronExpr:         r.CronExpr,
		Timezone:         r.Timezone,
		WebhookSecretSHA: r.WebhookSecretSHA,
		EventFilter:      r.EventFilter,
		NotifyOn:         string(r.NotifyOn),
		Enabled:          r.Enabled,
	}
	if t, ok := parseStamp(r.LastRunAt); ok {
		rec.LastRunAt = &t
	}
	if t, ok := parseStamp(r.NextRunAt); ok {
		rec.NextRunAt = &t
	}
	return rec
}

func fromSchedulerTriggerSource(src scheduler.TriggerSource) RoutineTriggerSource {
	switch src {
	case scheduler.TriggerSourceCron:
		return SourceSchedule
	case scheduler.TriggerSourceWebhook:
		return SourceWebhook
	case scheduler.TriggerSourceEvent:
		return SourceEvent
	case scheduler.TriggerSourceManualTest:
		return SourceManualTest
	default:
		return SourceSchedule
	}
}

func fromSchedulerRunStatus(st scheduler.RunStatus) RoutineRunStatus {
	switch st {
	case scheduler.RunStatusRunning:
		return RunRunning
	case scheduler.RunStatusSucceeded:
		return RunSucceeded
	case scheduler.RunStatusSkippedRateLimit:
		return RunSkippedRateLimit
	case scheduler.RunStatusFailed, scheduler.RunStatusInterrupted:
		return RunFailed
	default:
		return RunFailed
	}
}

func parseStamp(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

func lastMessageSnippet(msgs []projectstore.Message) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		for _, blk := range msgs[i].Content {
			if blk.Type == "text" && blk.Text != nil {
				text := strings.Join(strings.Fields(*blk.Text), " ")
				if text != "" {
					return truncateText(text, 200)
				}
			}
		}
	}
	return ""
}

func truncateText(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
