package bots

// Service methods: routine CRUD, test runs, webhooks, run history and event matching.

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
)

// ListRoutines lists all routines owned by botID.
func (s *Service) ListRoutines(ctx context.Context, botID string) ([]BotRoutine, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListRoutines(ctx, botID)
}

// CreateRoutine validates cron/timezone, generates a webhook secret when needed,
// computes schedule_summary and initial next_run_at, persists the routine, and
// publishes routine.updated and bot.updated.
func (s *Service) CreateRoutine(ctx context.Context, botID string, in CreateRoutineInput) (RoutineWithSecret, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return RoutineWithSecret{}, err
	}
	if in.TriggerKind == "" {
		in.TriggerKind = TriggerCron
	}
	if !in.TriggerKind.Valid() {
		return RoutineWithSecret{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, in.TriggerKind)
	}

	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = settings.Timezone
	}
	loc, err := scheduler.LoadLocation(tz)
	if err != nil {
		return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	in.Timezone = tz

	var plaintextSecret string
	switch in.TriggerKind {
	case TriggerCron:
		if strings.TrimSpace(in.CronExpr) == "" {
			return RoutineWithSecret{}, fmt.Errorf("%w: cron_expr is required for cron routines", ErrInvalid)
		}
		if err := scheduler.ValidateMinInterval(in.CronExpr, scheduler.MinCronInterval); err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		sched, err := scheduler.ParseCron(in.CronExpr)
		if err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = scheduler.HumanSummary(in.CronExpr)
		}
		next, err := sched.Next(s.now().UTC(), loc)
		if err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		in.NextRunAt = Stamp(next.UTC())
	case TriggerWebhook:
		plaintext, shaHex, err := scheduler.GenerateWebhookSecret()
		if err != nil {
			return RoutineWithSecret{}, err
		}
		plaintextSecret = plaintext
		in.WebhookSecretSHA = shaHex
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = "Webhook trigger"
		}
	case TriggerEvent:
		if err := validateEventFilter(in.EventFilter); err != nil {
			return RoutineWithSecret{}, err
		}
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = "Event: " + strings.TrimSpace(in.EventFilter["event_type"])
		}
	}

	routine, err := s.store.CreateRoutine(ctx, botID, in)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	s.events.PublishRoutineUpdated(routine)
	s.publishBotRefresh(ctx, botID)
	return RoutineWithSecret{Routine: routine, WebhookSecret: plaintextSecret}, nil
}

// UpdateRoutine validates schedule/timezone edits, recomputes next_run_at when needed,
// persists the update, and publishes routine.updated and bot.updated.
func (s *Service) UpdateRoutine(ctx context.Context, botID, routineID string, in UpdateRoutineInput) (BotRoutine, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return BotRoutine{}, err
	}
	if cur.BotID != botID {
		return BotRoutine{}, ErrNotFound
	}

	kind := cur.TriggerKind
	if in.TriggerKind != nil {
		if !in.TriggerKind.Valid() {
			return BotRoutine{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, *in.TriggerKind)
		}
		kind = *in.TriggerKind
	}
	tz := cur.Timezone
	if in.Timezone != nil {
		tz = strings.TrimSpace(*in.Timezone)
		if _, err := scheduler.LoadLocation(tz); err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
	}
	cronExpr := cur.CronExpr
	if in.CronExpr != nil {
		cronExpr = strings.TrimSpace(*in.CronExpr)
	}

	if kind == TriggerEvent && (in.TriggerKind != nil || in.EventFilter != nil) {
		filter := cur.EventFilter
		if in.EventFilter != nil {
			filter = *in.EventFilter
		}
		if err := validateEventFilter(filter); err != nil {
			return BotRoutine{}, err
		}
	}
	if kind == TriggerCron && (in.CronExpr != nil || in.Timezone != nil || in.TriggerKind != nil || in.Enabled != nil) {
		if cronExpr == "" {
			return BotRoutine{}, fmt.Errorf("%w: cron_expr is required for cron routines", ErrInvalid)
		}
		if err := scheduler.ValidateMinInterval(cronExpr, scheduler.MinCronInterval); err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		sched, err := scheduler.ParseCron(cronExpr)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		loc, err := scheduler.LoadLocation(tz)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		next, err := sched.Next(s.now().UTC(), loc)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		nextStr := Stamp(next.UTC())
		in.NextRunAt = &nextStr
		if in.ScheduleSummary == nil && in.CronExpr != nil {
			sum := scheduler.HumanSummary(cronExpr)
			in.ScheduleSummary = &sum
		}
	}

	updated, err := s.store.UpdateRoutine(ctx, routineID, in)
	if err != nil {
		return BotRoutine{}, err
	}
	if updated.TriggerKind == TriggerWebhook && !updated.HasWebhookSecret {
		if _, shaHex, gerr := scheduler.GenerateWebhookSecret(); gerr == nil {
			if withHash, serr := s.store.SetRoutineWebhookSecretHash(ctx, routineID, shaHex); serr == nil {
				updated = withHash
			}
		}
	}
	s.events.PublishRoutineUpdated(updated)
	s.publishBotRefresh(ctx, botID)
	return updated, nil
}

// DeleteRoutine removes a routine and publishes routine.updated (deleted=true) and bot.updated.
func (s *Service) DeleteRoutine(ctx context.Context, botID, routineID string) error {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return err
	}
	if cur.BotID != botID {
		return ErrNotFound
	}
	if err := s.store.DeleteRoutine(ctx, routineID); err != nil {
		return err
	}
	s.events.PublishRoutineDeleted(botID, routineID)
	s.publishBotRefresh(ctx, botID)
	return nil
}

// TestRoutine immediately triggers a manual_test run of a routine via the scheduler.
func (s *Service) TestRoutine(ctx context.Context, botID, routineID string) (BotRoutineRun, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return BotRoutineRun{}, err
	}
	if cur.BotID != botID {
		return BotRoutineRun{}, ErrNotFound
	}
	rec, err := s.scheduler.TestRoutine(ctx, routineID)
	if err != nil {
		return BotRoutineRun{}, err
	}
	return s.loadOrConvertRun(ctx, rec), nil
}

// RotateRoutineWebhook generates a fresh bearer secret for a routine and persists its SHA-256 hash.
func (s *Service) RotateRoutineWebhook(ctx context.Context, botID, routineID string) (RoutineWithSecret, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	if cur.BotID != botID {
		return RoutineWithSecret{}, ErrNotFound
	}
	plaintext, shaHex, err := scheduler.GenerateWebhookSecret()
	if err != nil {
		return RoutineWithSecret{}, err
	}
	updated, err := s.store.SetRoutineWebhookSecretHash(ctx, routineID, shaHex)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	s.events.PublishRoutineUpdated(updated)
	return RoutineWithSecret{Routine: updated, WebhookSecret: plaintext}, nil
}

// ListRoutineRuns returns the newest runs (up to 20) for routineID.
func (s *Service) ListRoutineRuns(ctx context.Context, botID, routineID string) ([]BotRoutineRun, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return nil, err
	}
	if cur.BotID != botID {
		return nil, ErrNotFound
	}
	return s.store.ListRoutineRuns(ctx, routineID)
}

// TriggerWebhook verifies the bearer token and dispatches a webhook routine run.
func (s *Service) TriggerWebhook(ctx context.Context, routineID, bearerToken string, body []byte) (BotRoutineRun, error) {
	rec, err := s.scheduler.TriggerWebhook(ctx, routineID, bearerToken, body)
	if errors.Is(err, scheduler.ErrRateLimited) {
		return s.loadOrConvertRun(ctx, rec), ErrRateLimited
	}
	if err != nil {
		return BotRoutineRun{}, err
	}
	return s.loadOrConvertRun(ctx, rec), nil
}

// MatchEvent evaluates and dispatches any enabled event routines matching eventType/attrs.
func (s *Service) MatchEvent(ctx context.Context, eventType string, attrs map[string]string) ([]BotRoutineRun, error) {
	recs, err := s.scheduler.MatchEvent(ctx, eventType, attrs)
	if err != nil {
		return nil, err
	}
	out := make([]BotRoutineRun, len(recs))
	for i, r := range recs {
		out[i] = s.loadOrConvertRun(ctx, r)
	}
	return out, nil
}
