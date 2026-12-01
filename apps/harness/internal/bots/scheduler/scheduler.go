package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// DefaultTickInterval is the polling cadence for due cron routines.
const DefaultTickInterval = 15 * time.Second

// TriggerKind classifies how a routine is activated.
type TriggerKind string

const (
	TriggerCron    TriggerKind = "cron"
	TriggerWebhook TriggerKind = "webhook"
	TriggerEvent   TriggerKind = "event"
)

// TriggerSource identifies what initiated a specific routine run.
type TriggerSource string

const (
	TriggerSourceCron       TriggerSource = "cron"
	TriggerSourceWebhook    TriggerSource = "webhook"
	TriggerSourceEvent      TriggerSource = "event"
	TriggerSourceManualTest TriggerSource = "manual_test"
)

// RunStatus tracks the lifecycle state of a routine run.
type RunStatus string

const (
	RunStatusRunning          RunStatus = "running"
	RunStatusSucceeded        RunStatus = "succeeded"
	RunStatusFailed           RunStatus = "failed"
	RunStatusSkippedRateLimit RunStatus = "skipped_rate_limit"
	RunStatusInterrupted      RunStatus = "interrupted"
)

var (
	ErrRoutineDisabled    = errors.New("routine is disabled")
	ErrInvalidTriggerKind = errors.New("routine trigger kind mismatch")
	ErrSchedulerStopped   = errors.New("scheduler is stopped")
)

// RoutineRecord is the decoupled routine snapshot consumed by the scheduler.
type RoutineRecord struct {
	ID               string
	BotID            string
	Name             string
	Instruction      string
	SkillID          string
	TriggerKind      TriggerKind
	CronExpr         string
	Timezone         string
	WebhookSecretSHA string
	EventFilter      map[string]string
	NotifyOn         string
	Enabled          bool
	LastRunAt        *time.Time
	NextRunAt        *time.Time
}

// RunRecord represents a single routine execution attempt.
type RunRecord struct {
	ID            string
	RoutineID     string
	BotID         string
	TriggerSource TriggerSource
	Status        RunStatus
	Payload       string
	Summary       string
	ErrorMessage  string
	StartedAt     time.Time
	FinishedAt    *time.Time
}

// ExecutionResult captures the outcome returned by Executor.ExecuteRoutine.
type ExecutionResult struct {
	Summary string
}

// Store persists routines, run history, and hourly rate-limit state.
type Store interface {
	RecoverInterruptedRuns(ctx context.Context) error
	GetLimits(ctx context.Context) (Limits, error)
	ListEnabledRoutines(ctx context.Context, kind TriggerKind) ([]RoutineRecord, error)
	GetRoutine(ctx context.Context, routineID string) (RoutineRecord, error)
	// CountRunsSince counts non-skipped runs started at or after since.
	// When routineID is empty, it counts globally across all routines.
	CountRunsSince(ctx context.Context, routineID string, since time.Time) (int, error)
	CreateRun(ctx context.Context, run RunRecord) (RunRecord, error)
	UpdateRun(ctx context.Context, run RunRecord) error
	// UpdateRoutineSchedule updates scheduling timestamps and status.
	// A nil lastRunAt, nil nextRunAt, or empty lastStatus leaves the corresponding field unchanged.
	UpdateRoutineSchedule(ctx context.Context, routineID string, lastRunAt, nextRunAt *time.Time, lastStatus RunStatus) error
}

// Executor runs a triggered routine asynchronously.
type Executor interface {
	ExecuteRoutine(ctx context.Context, routine RoutineRecord, run RunRecord, wrappedPayload string) (ExecutionResult, error)
}

// Config configures a Scheduler instance.
type Config struct {
	TickInterval  time.Duration
	Now           func() time.Time
	Logger        *slog.Logger
	Limits        Limits
	MaxConcurrent int
}

const defaultMaxConcurrent = 4

// Scheduler evaluates cron schedules, verifies webhooks, matches events, enforces
// rate limits, and dispatches routine executions asynchronously.
type Scheduler struct {
	store        Store
	exec         Executor
	tickInterval time.Duration
	now          func() time.Time
	logger       *slog.Logger
	defaultCaps  Limits
	sem          chan struct{}

	rateMu     sync.Mutex
	mu         sync.Mutex
	started    bool
	stopped    bool
	runCtx     context.Context
	cancel     context.CancelFunc
	stopCtx    context.Context
	stopCancel context.CancelFunc
	wg         sync.WaitGroup
}

// New constructs a Scheduler with the provided store, executor, and config.
func New(store Store, exec Executor, cfg Config) *Scheduler {
	interval := cfg.TickInterval
	if interval <= 0 {
		interval = DefaultTickInterval
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	maxConc := cfg.MaxConcurrent
	if maxConc <= 0 {
		maxConc = defaultMaxConcurrent
	}
	stopCtx, stopCancel := context.WithCancel(context.Background())
	return &Scheduler{
		store:        store,
		exec:         exec,
		tickInterval: interval,
		now:          nowFn,
		logger:       logger,
		defaultCaps:  cfg.Limits.normalized(),
		sem:          make(chan struct{}, maxConc),
		stopCtx:      stopCtx,
		stopCancel:   stopCancel,
	}
}

// Start recovers interrupted runs and launches the background cron tick loop.
func (s *Scheduler) Start(ctx context.Context) error {
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return ErrSchedulerStopped
	}
	if s.started {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	if err := s.store.RecoverInterruptedRuns(ctx); err != nil {
		return fmt.Errorf("recover interrupted runs: %w", err)
	}

	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return ErrSchedulerStopped
	}
	if s.started {
		s.mu.Unlock()
		return nil
	}
	runCtx, cancel := context.WithCancel(ctx)
	s.runCtx = runCtx
	s.cancel = cancel
	s.started = true
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		ticker := time.NewTicker(s.tickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				if err := s.Tick(runCtx); err != nil && runCtx.Err() == nil {
					s.logger.Warn("scheduler tick failed", "error", err)
				}
			}
		}
	}()
	return nil
}

// Stop cancels the tick loop and in-flight executions, then waits for all goroutines to exit.
func (s *Scheduler) Stop() {
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		s.wg.Wait()
		return
	}
	s.stopped = true
	cancel := s.cancel
	stopCancel := s.stopCancel
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if stopCancel != nil {
		stopCancel()
	}
	s.wg.Wait()
}

// Wait blocks until all currently dispatched background executions have finished.
func (s *Scheduler) Wait() {
	s.wg.Wait()
}

// Tick evaluates all enabled cron routines against the current clock.
func (s *Scheduler) Tick(ctx context.Context) error {
	if s.isStopped() {
		return ErrSchedulerStopped
	}
	now := s.now().UTC()
	routines, err := s.store.ListEnabledRoutines(ctx, TriggerCron)
	if err != nil {
		return fmt.Errorf("list enabled cron routines: %w", err)
	}
	limits, err := s.loadLimits(ctx)
	if err != nil {
		return err
	}

	for _, r := range routines {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !r.Enabled || r.TriggerKind != TriggerCron {
			continue
		}
		// Fast path: skip non-due routines before parsing cron or resolving timezone.
		if r.NextRunAt != nil && r.NextRunAt.After(now) {
			continue
		}
		if err := ValidateMinInterval(r.CronExpr, MinCronInterval); err != nil {
			s.logger.Warn("skipping routine with invalid cron schedule", "routine_id", r.ID, "error", err)
			continue
		}
		sched, err := ParseCron(r.CronExpr)
		if err != nil {
			s.logger.Warn("skipping routine with unparseable cron", "routine_id", r.ID, "error", err)
			continue
		}
		loc, err := LoadLocation(r.Timezone)
		if err != nil {
			s.logger.Warn("skipping routine with invalid timezone", "routine_id", r.ID, "error", err)
			continue
		}

		// Initialize missing next_run_at without firing retroactively.
		if r.NextRunAt == nil {
			next, err := sched.Next(now, loc)
			if err != nil {
				s.logger.Warn("compute initial next_run_at failed", "routine_id", r.ID, "error", err)
				continue
			}
			nextUTC := next.UTC()
			if err := s.store.UpdateRoutineSchedule(ctx, r.ID, nil, &nextUTC, ""); err != nil {
				s.logger.Warn("persist initial next_run_at failed", "routine_id", r.ID, "error", err)
			}
			continue
		}

		next, err := sched.Next(now, loc)
		if err != nil {
			s.logger.Warn("compute next_run_at failed", "routine_id", r.ID, "error", err)
			continue
		}
		nextUTC := next.UTC()

		run, rateLimited, err := s.recordLimitedRun(ctx, r, TriggerSourceCron, "", now, &nextUTC, limits)
		if err != nil {
			s.logger.Warn("record cron run failed", "routine_id", r.ID, "error", err)
			continue
		}
		if rateLimited {
			continue
		}
		r.NextRunAt = &nextUTC
		s.dispatch(r, run, "")
	}
	return nil
}

// TriggerWebhook authenticates bearerToken, enforces rate limits, records the run, and dispatches execution.
func (s *Scheduler) TriggerWebhook(ctx context.Context, routineID, bearerToken string, body []byte) (RunRecord, error) {
	if s.isStopped() {
		return RunRecord{}, ErrSchedulerStopped
	}
	r, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		// An unknown routine answers exactly like a wrong secret, so routine ids
		// cannot be probed through the unauthenticated webhook endpoint (F11).
		s.logger.Debug("webhook for unknown routine", "routine_id", routineID, "error", err)
		return RunRecord{}, ErrUnauthorizedWebhook
	}
	if !VerifyWebhookSecret(stripBearerPrefix(bearerToken), r.WebhookSecretSHA) {
		return RunRecord{}, ErrUnauthorizedWebhook
	}
	if r.TriggerKind != TriggerWebhook {
		return RunRecord{}, fmt.Errorf("%w: expected %q, got %q", ErrInvalidTriggerKind, TriggerWebhook, r.TriggerKind)
	}
	if !r.Enabled {
		return RunRecord{}, ErrRoutineDisabled
	}

	limits, err := s.loadLimits(ctx)
	if err != nil {
		return RunRecord{}, err
	}
	now := s.now().UTC()
	payload := string(body)
	run, rateLimited, err := s.recordLimitedRun(ctx, r, TriggerSourceWebhook, payload, now, nil, limits)
	if err != nil {
		return RunRecord{}, err
	}
	if rateLimited {
		return run, ErrRateLimited
	}
	wrapped := WrapUntrustedPayload("webhook:"+r.ID, payload)
	s.dispatch(r, run, wrapped)
	return run, nil
}

// TestRoutine records a manual_test run and dispatches immediately, even if the routine is paused.
func (s *Scheduler) TestRoutine(ctx context.Context, routineID string) (RunRecord, error) {
	if s.isStopped() {
		return RunRecord{}, ErrSchedulerStopped
	}
	r, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return RunRecord{}, fmt.Errorf("load routine for test: %w", err)
	}
	now := s.now().UTC()
	run, err := s.store.CreateRun(ctx, RunRecord{
		RoutineID:     r.ID,
		BotID:         r.BotID,
		TriggerSource: TriggerSourceManualTest,
		Status:        RunStatusRunning,
		StartedAt:     now,
	})
	if err != nil {
		return RunRecord{}, fmt.Errorf("create manual test run: %w", err)
	}
	if err := s.store.UpdateRoutineSchedule(ctx, r.ID, &now, nil, RunStatusRunning); err != nil {
		return RunRecord{}, fmt.Errorf("update routine schedule: %w", err)
	}
	s.dispatch(r, run, "")
	return run, nil
}

// EventAttrSourceBotID is the event attribute naming the bot that caused an
// event; routines of that bot are not matched.
const EventAttrSourceBotID = "source_bot_id"

// MatchEvent dispatches every enabled event routine whose event_filter matches all specified key-value pairs.
func (s *Scheduler) MatchEvent(ctx context.Context, eventType string, attrs map[string]string) ([]RunRecord, error) {
	if s.isStopped() {
		return nil, ErrSchedulerStopped
	}
	routines, err := s.store.ListEnabledRoutines(ctx, TriggerEvent)
	if err != nil {
		return nil, fmt.Errorf("list enabled event routines: %w", err)
	}
	limits, err := s.loadLimits(ctx)
	if err != nil {
		return nil, err
	}

	payloadBytes, err := json.Marshal(struct {
		EventType string            `json:"event_type"`
		Attrs     map[string]string `json:"attrs,omitempty"`
	}{
		EventType: eventType,
		Attrs:     attrs,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal event payload: %w", err)
	}
	payload := string(payloadBytes)
	wrapped := WrapUntrustedPayload("event:"+eventType, payload)
	now := s.now().UTC()

	var runs []RunRecord
	for _, r := range routines {
		if !r.Enabled || r.TriggerKind != TriggerEvent {
			continue
		}
		if src := attrs[EventAttrSourceBotID]; src != "" && src == r.BotID {
			continue // a bot's own event never starts its own routine (no self-trigger loop)
		}
		if !matchesEventFilter(r.EventFilter, eventType, attrs) {
			continue
		}
		run, rateLimited, err := s.recordLimitedRun(ctx, r, TriggerSourceEvent, payload, now, nil, limits)
		if err != nil {
			s.logger.Warn("record event run failed", "routine_id", r.ID, "error", err)
			continue
		}
		runs = append(runs, run)
		if !rateLimited {
			s.dispatch(r, run, wrapped)
		}
	}
	return runs, nil
}

func (s *Scheduler) isStopped() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stopped
}

func (s *Scheduler) loadLimits(ctx context.Context) (Limits, error) {
	caps, err := s.store.GetLimits(ctx)
	if err != nil {
		return Limits{}, fmt.Errorf("load rate limits: %w", err)
	}
	if caps.PerRoutineHourly <= 0 {
		caps.PerRoutineHourly = s.defaultCaps.PerRoutineHourly
	}
	if caps.GlobalHourly <= 0 {
		caps.GlobalHourly = s.defaultCaps.GlobalHourly
	}
	return caps.normalized(), nil
}

func (s *Scheduler) recordLimitedRun(
	ctx context.Context,
	r RoutineRecord,
	source TriggerSource,
	payload string,
	now time.Time,
	nextRunAt *time.Time,
	limits Limits,
) (RunRecord, bool, error) {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()

	reason, err := checkHourlyLimits(ctx, s.store, r.ID, now, limits)
	if err != nil {
		return RunRecord{}, false, err
	}
	if reason != "" {
		finished := now
		run, err := s.store.CreateRun(ctx, RunRecord{
			RoutineID:     r.ID,
			BotID:         r.BotID,
			TriggerSource: source,
			Status:        RunStatusSkippedRateLimit,
			Payload:       payload,
			ErrorMessage:  reason,
			StartedAt:     now,
			FinishedAt:    &finished,
		})
		if err != nil {
			return RunRecord{}, true, fmt.Errorf("create skipped run: %w", err)
		}
		if err := s.store.UpdateRoutineSchedule(ctx, r.ID, nil, nextRunAt, RunStatusSkippedRateLimit); err != nil {
			return run, true, fmt.Errorf("update schedule after rate limit: %w", err)
		}
		return run, true, nil
	}

	run, err := s.store.CreateRun(ctx, RunRecord{
		RoutineID:     r.ID,
		BotID:         r.BotID,
		TriggerSource: source,
		Status:        RunStatusRunning,
		Payload:       payload,
		StartedAt:     now,
	})
	if err != nil {
		return RunRecord{}, false, fmt.Errorf("create run: %w", err)
	}
	lastRun := now
	if err := s.store.UpdateRoutineSchedule(ctx, r.ID, &lastRun, nextRunAt, RunStatusRunning); err != nil {
		return run, false, fmt.Errorf("update routine schedule: %w", err)
	}
	return run, false, nil
}

func (s *Scheduler) dispatch(routine RoutineRecord, run RunRecord, wrappedPayload string) {
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return
	}
	execCtx := s.runCtx
	if execCtx == nil {
		execCtx = s.stopCtx
	}
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		select {
		case s.sem <- struct{}{}:
			defer func() { <-s.sem }()
		case <-execCtx.Done():
			finished := s.now().UTC()
			run.FinishedAt = &finished
			run.Status = RunStatusInterrupted
			run.ErrorMessage = execCtx.Err().Error()
			persistCtx, cancel := context.WithTimeout(context.WithoutCancel(execCtx), 5*time.Second)
			defer cancel()
			_ = s.store.UpdateRun(persistCtx, run)
			_ = s.store.UpdateRoutineSchedule(persistCtx, routine.ID, nil, nil, run.Status)
			return
		}
		res, err := s.exec.ExecuteRoutine(execCtx, routine, run, wrappedPayload)

		finished := s.now().UTC()
		run.FinishedAt = &finished
		switch {
		case err == nil:
			run.Status = RunStatusSucceeded
			run.Summary = res.Summary
		case execCtx.Err() != nil:
			run.Status = RunStatusInterrupted
			run.ErrorMessage = err.Error()
		default:
			run.Status = RunStatusFailed
			run.ErrorMessage = err.Error()
		}

		// Persist terminal status even if the scheduler context is canceling.
		persistCtx, cancel := context.WithTimeout(context.WithoutCancel(execCtx), 5*time.Second)
		defer cancel()
		if updateErr := s.store.UpdateRun(persistCtx, run); updateErr != nil {
			s.logger.Warn("update finished run failed", "run_id", run.ID, "error", updateErr)
		}
		if schedErr := s.store.UpdateRoutineSchedule(persistCtx, routine.ID, nil, nil, run.Status); schedErr != nil {
			s.logger.Warn("update routine status failed", "routine_id", routine.ID, "error", schedErr)
		}
	}()
}

func matchesEventFilter(filter map[string]string, eventType string, attrs map[string]string) bool {
	if len(filter) == 0 {
		return false
	}
	for k, want := range filter {
		got, ok := attrs[k]
		if !ok && (k == "event_type" || k == "event" || k == "type") {
			got = eventType
			ok = eventType != ""
		}
		if !ok {
			return false
		}
		if want == "*" {
			if got == "" {
				return false
			}
			continue
		}
		if got != want {
			return false
		}
	}
	return true
}
