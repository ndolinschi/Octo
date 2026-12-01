package bots

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

const maxRunsPerRoutine = 20

const routineSelectSQL = `
SELECT id, bot_id, name, instruction, skill_id, trigger_kind, cron_expr, timezone,
       schedule_summary, webhook_secret_sha, event_filter_json, notify_on, enabled,
       last_run_at, next_run_at, last_status, created_at, updated_at
FROM bot_routines`

func scanRoutine(sc rowScanner) (BotRoutine, error) {
	var (
		r                                        BotRoutine
		triggerKind, notifyOn, lastStatus, evRaw string
		enabled                                  int
	)
	err := sc.Scan(
		&r.ID, &r.BotID, &r.Name, &r.Instruction, &r.SkillID, &triggerKind, &r.CronExpr, &r.Timezone,
		&r.ScheduleSummary, &r.WebhookSecretSHA, &evRaw, &notifyOn, &enabled,
		&r.LastRunAt, &r.NextRunAt, &lastStatus, &r.CreatedAt, &r.UpdatedAt,
	)
	if err != nil {
		return BotRoutine{}, err
	}
	r.TriggerKind = RoutineTriggerKind(triggerKind)
	r.NotifyOn = RoutineNotifyOn(notifyOn)
	r.LastStatus = RoutineRunStatus(lastStatus)
	r.Enabled = intToBool(enabled)
	r.HasWebhookSecret = r.WebhookSecretSHA != ""
	if r.TriggerKind == TriggerWebhook || r.HasWebhookSecret {
		r.WebhookURL = "/v1/webhooks/routines/" + r.ID
	}
	r.EventFilter = decodeStringMap(evRaw)
	return r, nil
}

func (s *Store) ListRoutines(ctx context.Context, botID string) ([]BotRoutine, error) {
	rows, err := s.db.QueryContext(ctx, routineSelectSQL+` WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC`, botID)
	if err != nil {
		return nil, fmt.Errorf("list routines: %w", err)
	}
	defer rows.Close()
	return collectRoutines(rows)
}

func (s *Store) ListAllEnabledRoutines(ctx context.Context) ([]BotRoutine, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT r.id, r.bot_id, r.name, r.instruction, r.skill_id, r.trigger_kind, r.cron_expr, r.timezone,
       r.schedule_summary, r.webhook_secret_sha, r.event_filter_json, r.notify_on, r.enabled,
       r.last_run_at, r.next_run_at, r.last_status, r.created_at, r.updated_at
FROM bot_routines r
JOIN bots b ON b.id = r.bot_id
WHERE r.enabled = 1 AND b.enabled = 1
ORDER BY r.created_at ASC, r.rowid ASC`)
	if err != nil {
		return nil, fmt.Errorf("list enabled routines: %w", err)
	}
	defer rows.Close()
	return collectRoutines(rows)
}

func collectRoutines(rows *sql.Rows) ([]BotRoutine, error) {
	out := make([]BotRoutine, 0)
	for rows.Next() {
		r, err := scanRoutine(rows)
		if err != nil {
			return nil, fmt.Errorf("scan routine: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate routines: %w", err)
	}
	return out, nil
}

func (s *Store) GetRoutine(ctx context.Context, id string) (BotRoutine, error) {
	r, err := scanRoutine(s.db.QueryRowContext(ctx, routineSelectSQL+` WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return BotRoutine{}, ErrNotFound
	}
	if err != nil {
		return BotRoutine{}, fmt.Errorf("get routine: %w", err)
	}
	return r, nil
}

func (s *Store) CreateRoutine(ctx context.Context, botID string, in CreateRoutineInput) (BotRoutine, error) {
	if err := s.botExists(ctx, s.db, botID); err != nil {
		return BotRoutine{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return BotRoutine{}, fmt.Errorf("%w: routine name is required", ErrInvalid)
	}
	instruction := strings.TrimSpace(in.Instruction)
	if instruction == "" {
		return BotRoutine{}, fmt.Errorf("%w: routine instruction is required", ErrInvalid)
	}
	kind := in.TriggerKind
	if kind == "" {
		kind = TriggerCron
	}
	if !kind.Valid() {
		return BotRoutine{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, kind)
	}
	notifyOn := in.NotifyOn
	if notifyOn == "" {
		notifyOn = NotifyChangesOnly
	}
	if !notifyOn.Valid() {
		return BotRoutine{}, fmt.Errorf("%w: invalid notify_on %q", ErrInvalid, notifyOn)
	}
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = LocalTimezone()
	}
	enabled := in.Enabled == nil || *in.Enabled
	evFilter := in.EventFilter
	if evFilter == nil {
		evFilter = map[string]string{}
	}
	evJSON, err := encodeJSON(evFilter)
	if err != nil {
		return BotRoutine{}, fmt.Errorf("encode event_filter: %w", err)
	}

	id := NewID("rtn")
	now := Now()
	_, err = s.db.ExecContext(ctx, `
INSERT INTO bot_routines (
	id, bot_id, name, instruction, skill_id, trigger_kind, cron_expr, timezone,
	schedule_summary, webhook_secret_sha, event_filter_json, notify_on, enabled,
	last_run_at, next_run_at, last_status, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '', ?, ?)`,
		id, botID, name, instruction, strings.TrimSpace(in.SkillID), string(kind),
		strings.TrimSpace(in.CronExpr), tz, strings.TrimSpace(in.ScheduleSummary),
		strings.TrimSpace(in.WebhookSecretSHA), evJSON, string(notifyOn),
		boolToInt(enabled), strings.TrimSpace(in.NextRunAt), now, now,
	)
	if err != nil {
		return BotRoutine{}, fmt.Errorf("insert routine: %w", err)
	}
	return s.GetRoutine(ctx, id)
}

func (s *Store) UpdateRoutine(ctx context.Context, id string, in UpdateRoutineInput) (BotRoutine, error) {
	cur, err := s.GetRoutine(ctx, id)
	if err != nil {
		return BotRoutine{}, err
	}
	if in.Name != nil {
		name := strings.TrimSpace(*in.Name)
		if name == "" {
			return BotRoutine{}, fmt.Errorf("%w: routine name must not be empty", ErrInvalid)
		}
		cur.Name = name
	}
	if in.Instruction != nil {
		inst := strings.TrimSpace(*in.Instruction)
		if inst == "" {
			return BotRoutine{}, fmt.Errorf("%w: routine instruction must not be empty", ErrInvalid)
		}
		cur.Instruction = inst
	}
	if in.SkillID != nil {
		cur.SkillID = strings.TrimSpace(*in.SkillID)
	}
	if in.TriggerKind != nil {
		if !in.TriggerKind.Valid() {
			return BotRoutine{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, *in.TriggerKind)
		}
		cur.TriggerKind = *in.TriggerKind
	}
	if in.CronExpr != nil {
		cur.CronExpr = strings.TrimSpace(*in.CronExpr)
	}
	if in.Timezone != nil {
		tz := strings.TrimSpace(*in.Timezone)
		if tz == "" {
			return BotRoutine{}, fmt.Errorf("%w: timezone must not be empty", ErrInvalid)
		}
		cur.Timezone = tz
	}
	if in.ScheduleSummary != nil {
		cur.ScheduleSummary = strings.TrimSpace(*in.ScheduleSummary)
	}
	if in.EventFilter != nil {
		cur.EventFilter = *in.EventFilter
	}
	if in.NotifyOn != nil {
		if !in.NotifyOn.Valid() {
			return BotRoutine{}, fmt.Errorf("%w: invalid notify_on %q", ErrInvalid, *in.NotifyOn)
		}
		cur.NotifyOn = *in.NotifyOn
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if in.LastRunAt != nil {
		cur.LastRunAt = strings.TrimSpace(*in.LastRunAt)
	}
	if in.NextRunAt != nil {
		cur.NextRunAt = strings.TrimSpace(*in.NextRunAt)
	}
	if in.LastStatus != nil {
		if *in.LastStatus != "" && !in.LastStatus.Valid() {
			return BotRoutine{}, fmt.Errorf("%w: invalid last_status %q", ErrInvalid, *in.LastStatus)
		}
		cur.LastStatus = *in.LastStatus
	}

	evFilter := cur.EventFilter
	if evFilter == nil {
		evFilter = map[string]string{}
	}
	evJSON, err := encodeJSON(evFilter)
	if err != nil {
		return BotRoutine{}, fmt.Errorf("encode event_filter: %w", err)
	}

	_, err = s.db.ExecContext(ctx, `
UPDATE bot_routines SET
	name = ?, instruction = ?, skill_id = ?, trigger_kind = ?, cron_expr = ?,
	timezone = ?, schedule_summary = ?, event_filter_json = ?, notify_on = ?,
	enabled = ?, last_run_at = ?, next_run_at = ?, last_status = ?, updated_at = ?
WHERE id = ?`,
		cur.Name, cur.Instruction, cur.SkillID, string(cur.TriggerKind), cur.CronExpr,
		cur.Timezone, cur.ScheduleSummary, evJSON, string(cur.NotifyOn),
		boolToInt(cur.Enabled), cur.LastRunAt, cur.NextRunAt, string(cur.LastStatus), Now(), id,
	)
	if err != nil {
		return BotRoutine{}, fmt.Errorf("update routine: %w", err)
	}
	return s.GetRoutine(ctx, id)
}

func (s *Store) DeleteRoutine(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM bot_routines WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("delete routine: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("delete routine rows affected: %w", err)
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) SetRoutineWebhookSecretHash(ctx context.Context, id, sha256Hex string) (BotRoutine, error) {
	res, err := s.db.ExecContext(ctx, `
UPDATE bot_routines SET webhook_secret_sha = ?, updated_at = ? WHERE id = ?`,
		strings.TrimSpace(sha256Hex), Now(), id,
	)
	if err != nil {
		return BotRoutine{}, fmt.Errorf("set routine webhook secret: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return BotRoutine{}, fmt.Errorf("set routine webhook secret rows affected: %w", err)
	}
	if n == 0 {
		return BotRoutine{}, ErrNotFound
	}
	return s.GetRoutine(ctx, id)
}

const routineRunSelectSQL = `
SELECT rr.id, rr.routine_id, COALESCE(r.name, ''), rr.bot_id, rr.trigger_source, rr.status,
       rr.turn_message_id, rr.payload_preview, rr.summary, rr.error, rr.started_at, rr.finished_at
FROM bot_routine_runs rr
LEFT JOIN bot_routines r ON r.id = rr.routine_id`

func scanRoutineRun(sc rowScanner) (BotRoutineRun, error) {
	var (
		run            BotRoutineRun
		source, status string
		turnMsgID      sql.NullInt64
	)
	err := sc.Scan(
		&run.ID, &run.RoutineID, &run.RoutineName, &run.BotID, &source, &status,
		&turnMsgID, &run.PayloadPreview, &run.Summary, &run.Error, &run.StartedAt, &run.FinishedAt,
	)
	if err != nil {
		return BotRoutineRun{}, err
	}
	run.TriggerSource = RoutineTriggerSource(source)
	run.Status = RoutineRunStatus(status)
	run.TurnMessageID = ptrInt64(turnMsgID)
	return run, nil
}

func (s *Store) RecordRoutineRun(ctx context.Context, run BotRoutineRun) (BotRoutineRun, error) {
	if strings.TrimSpace(run.RoutineID) == "" || strings.TrimSpace(run.BotID) == "" {
		return BotRoutineRun{}, fmt.Errorf("%w: routine_id and bot_id are required", ErrInvalid)
	}
	if !run.TriggerSource.Valid() {
		return BotRoutineRun{}, fmt.Errorf("%w: invalid trigger_source %q", ErrInvalid, run.TriggerSource)
	}
	if !run.Status.Valid() {
		return BotRoutineRun{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, run.Status)
	}
	if run.ID == "" {
		run.ID = NewID("run")
	}
	if run.StartedAt == "" {
		run.StartedAt = Now()
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("begin record routine run tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	_, err = tx.ExecContext(ctx, `
INSERT INTO bot_routine_runs (
	id, routine_id, bot_id, trigger_source, status, turn_message_id,
	payload_preview, summary, error, started_at, finished_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		run.ID, run.RoutineID, run.BotID, string(run.TriggerSource), string(run.Status),
		nullInt64(run.TurnMessageID), run.PayloadPreview, run.Summary, run.Error, run.StartedAt, run.FinishedAt,
	)
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("insert routine run: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
UPDATE bot_routines SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?`,
		run.StartedAt, string(run.Status), Now(), run.RoutineID,
	); err != nil {
		return BotRoutineRun{}, fmt.Errorf("update routine last_run: %w", err)
	}

	// Retain the newest 20 runs per routine AND every run within the last hour
	// so hourly rate-limit accounting (CountRunsSince) cannot be bypassed by
	// 20-row pruning or bursts of skipped_rate_limit inserts.
	refTime := time.Now().UTC()
	if parsed, perr := time.Parse(time.RFC3339Nano, run.StartedAt); perr == nil {
		refTime = parsed.UTC()
	}
	rateLimitCutoff := Stamp(refTime.Add(-time.Hour))
	if _, err := tx.ExecContext(ctx, `
DELETE FROM bot_routine_runs
WHERE routine_id = ?
  AND started_at < ?
  AND id NOT IN (
    SELECT id FROM bot_routine_runs
    WHERE routine_id = ?
    ORDER BY started_at DESC, rowid DESC
    LIMIT ?
  )`, run.RoutineID, rateLimitCutoff, run.RoutineID, maxRunsPerRoutine); err != nil {
		return BotRoutineRun{}, fmt.Errorf("prune routine runs: %w", err)
	}

	out, err := scanRoutineRun(tx.QueryRowContext(ctx, routineRunSelectSQL+` WHERE rr.id = ?`, run.ID))
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("reload routine run: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return BotRoutineRun{}, fmt.Errorf("commit routine run: %w", err)
	}
	return out, nil
}

func (s *Store) UpdateRoutineRun(ctx context.Context, id string, in UpdateRoutineRunInput) (BotRoutineRun, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("begin update routine run tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := scanRoutineRun(tx.QueryRowContext(ctx, routineRunSelectSQL+` WHERE rr.id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return BotRoutineRun{}, ErrNotFound
	}
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("load routine run: %w", err)
	}

	if in.Status != nil {
		if !in.Status.Valid() {
			return BotRoutineRun{}, fmt.Errorf("%w: invalid status %q", ErrInvalid, *in.Status)
		}
		cur.Status = *in.Status
		if cur.FinishedAt == "" && in.FinishedAt == nil && isTerminalRunStatus(cur.Status) {
			cur.FinishedAt = Now()
		}
	}
	if in.TurnMessageID != nil {
		v := *in.TurnMessageID
		cur.TurnMessageID = &v
	}
	if in.PayloadPreview != nil {
		cur.PayloadPreview = *in.PayloadPreview
	}
	if in.Summary != nil {
		cur.Summary = *in.Summary
	}
	if in.Error != nil {
		cur.Error = *in.Error
	}
	if in.FinishedAt != nil {
		cur.FinishedAt = strings.TrimSpace(*in.FinishedAt)
	}

	_, err = tx.ExecContext(ctx, `
UPDATE bot_routine_runs SET
	status = ?, turn_message_id = ?, payload_preview = ?, summary = ?, error = ?, finished_at = ?
WHERE id = ?`,
		string(cur.Status), nullInt64(cur.TurnMessageID), cur.PayloadPreview, cur.Summary, cur.Error, cur.FinishedAt, id,
	)
	if err != nil {
		return BotRoutineRun{}, fmt.Errorf("update routine run: %w", err)
	}

	if in.Status != nil {
		var latestID string
		err := tx.QueryRowContext(ctx, `
SELECT id FROM bot_routine_runs WHERE routine_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
			cur.RoutineID,
		).Scan(&latestID)
		if err == nil && latestID == cur.ID {
			if _, err := tx.ExecContext(ctx, `
UPDATE bot_routines SET last_status = ?, updated_at = ? WHERE id = ?`,
				string(cur.Status), Now(), cur.RoutineID,
			); err != nil {
				return BotRoutineRun{}, fmt.Errorf("sync routine last_status: %w", err)
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return BotRoutineRun{}, fmt.Errorf("commit update routine run: %w", err)
	}
	return cur, nil
}

func (s *Store) ListRoutineRuns(ctx context.Context, routineID string) ([]BotRoutineRun, error) {
	rows, err := s.db.QueryContext(ctx,
		routineRunSelectSQL+` WHERE rr.routine_id = ? ORDER BY rr.started_at DESC, rr.rowid DESC LIMIT ?`,
		routineID, maxRunsPerRoutine,
	)
	if err != nil {
		return nil, fmt.Errorf("list routine runs: %w", err)
	}
	defer rows.Close()
	return collectRoutineRuns(rows)
}

func (s *Store) ListBotRoutineRuns(ctx context.Context, botID string, limit int) ([]BotRoutineRun, error) {
	if limit <= 0 {
		limit = maxRunsPerRoutine
	}
	rows, err := s.db.QueryContext(ctx,
		routineRunSelectSQL+` WHERE rr.bot_id = ? ORDER BY rr.started_at DESC, rr.rowid DESC LIMIT ?`,
		botID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("list bot routine runs: %w", err)
	}
	defer rows.Close()
	return collectRoutineRuns(rows)
}

func collectRoutineRuns(rows *sql.Rows) ([]BotRoutineRun, error) {
	out := make([]BotRoutineRun, 0)
	for rows.Next() {
		run, err := scanRoutineRun(rows)
		if err != nil {
			return nil, fmt.Errorf("scan routine run: %w", err)
		}
		out = append(out, run)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate routine runs: %w", err)
	}
	return out, nil
}

// RecoverInterruptedRuns marks stale queued/running runs as failed on startup.
func (s *Store) RecoverInterruptedRuns(ctx context.Context) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin recover interrupted runs tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	now := Now()
	res, err := tx.ExecContext(ctx, `
UPDATE bot_routine_runs
SET status = 'failed',
    error = CASE WHEN error = '' THEN 'interrupted by harness restart' ELSE error END,
    finished_at = CASE WHEN finished_at = '' THEN ? ELSE finished_at END
WHERE status IN ('queued', 'running')`, now)
	if err != nil {
		return 0, fmt.Errorf("recover interrupted runs: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("recover interrupted runs rows affected: %w", err)
	}

	if _, err := tx.ExecContext(ctx, `
UPDATE bot_routines
SET last_status = 'failed', updated_at = ?
WHERE last_status IN ('queued', 'running')`, now); err != nil {
		return 0, fmt.Errorf("recover interrupted routine statuses: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit recover interrupted runs: %w", err)
	}
	return n, nil
}

// CountRunsSince counts non-skipped runs since the given timestamp, globally or for one routine.
func (s *Store) CountRunsSince(ctx context.Context, since time.Time, routineID string) (int, error) {
	stamp := Stamp(since)
	var (
		n   int
		err error
	)
	if strings.TrimSpace(routineID) == "" {
		err = s.db.QueryRowContext(ctx, `
SELECT COUNT(*) FROM bot_routine_runs
WHERE started_at >= ? AND status != 'skipped_rate_limit'`, stamp).Scan(&n)
	} else {
		err = s.db.QueryRowContext(ctx, `
SELECT COUNT(*) FROM bot_routine_runs
WHERE routine_id = ? AND started_at >= ? AND status != 'skipped_rate_limit'`, routineID, stamp).Scan(&n)
	}
	if err != nil {
		return 0, fmt.Errorf("count routine runs since: %w", err)
	}
	return n, nil
}

func isTerminalRunStatus(s RoutineRunStatus) bool {
	return s == RunSucceeded || s == RunFailed || s == RunSkippedRateLimit
}
