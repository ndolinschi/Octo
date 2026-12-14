package projectstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"strings"
)

// agentSelect reads an agent row with its newest main-thread API usage row's
// served_model and tier in a single usage_agent index lookup instead of two
// separate correlated subqueries.
const agentSelect = `SELECT a.id, a.parent_id, a.depth, a.role, a.title, a.task, a.model, a.tier, a.status, a.result, a.error,
	a.spawn_tool_use_id, a.input_tokens, a.output_tokens, a.created_at, a.started_at, a.finished_at,
	a.context_used, a.context_size, a.route_reason, a.route_band, a.route_request_id, a.route_choice,
	NULLIF(u.served_model, ''), NULLIF(u.tier, ''), a.plan_json, a.error_hint, a.session_id
	FROM agents a
	LEFT JOIN usage u ON u.id = (
		SELECT u2.id FROM usage u2
		WHERE u2.agent_id = a.id AND u2.source = 'api' AND u2.role IS NULL
			AND COALESCE(u2.route_trigger, '') <> 'compact'
		ORDER BY u2.id DESC LIMIT 1
	)`

type scanner interface{ Scan(dest ...any) error }

func (d *DB) scanAgent(r scanner) (Agent, error) {
	a := Agent{ProjectID: d.id}
	var tier sql.NullString
	var parent, result, errText, spawn, started, finished sql.NullString
	var ctxUsed, ctxSize sql.NullInt64
	var served, routed, rReason, rBand, rReq, rChoice, plan, errHint sql.NullString
	err := r.Scan(&a.ID, &parent, &a.Depth, &a.Role, &a.Title, &a.Task, &a.Model, &tier, &a.Status,
		&result, &errText, &spawn, &a.InputTokens, &a.OutputTokens, &a.CreatedAt, &started, &finished, &ctxUsed, &ctxSize,
		&rReason, &rBand, &rReq, &rChoice, &served, &routed, &plan, &errHint, &a.SessionID)
	if err != nil {
		return a, err
	}
	a.ParentID = nullStr(parent)
	a.Result = nullStr(result)
	a.Error = nullStr(errText)
	a.ErrorHint = nullStr(errHint)
	a.SpawnToolUseID = nullStr(spawn)
	a.StartedAt = nullStr(started)
	a.FinishedAt = nullStr(finished)
	a.ContextUsed = nullInt(ctxUsed)
	a.ContextSize = nullInt(ctxSize)
	a.ServedModel = nullStr(served)
	a.RoutedTier = nullStr(routed)
	a.RouteReason, a.RouteBand, a.RouteRequestID, a.RouteChoice = nullStr(rReason), nullStr(rBand), nullStr(rReq), nullStr(rChoice)
	if plan.Valid && plan.String != "" {
		_ = json.Unmarshal([]byte(plan.String), &a.Plan) // a bad value is no plan
	}
	if tier.Valid {
		t := Tier(tier.String)
		a.Tier = &t
	}
	return a, nil
}

func nullStr(n sql.NullString) *string {
	if !n.Valid {
		return nil
	}
	return &n.String
}

func nullInt(n sql.NullInt64) *int64 {
	if !n.Valid {
		return nil
	}
	return &n.Int64
}

func copyStrPtr(p *string) *string {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func copyTierPtr(p *Tier) *Tier {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func nonEmptyPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (d *DB) CreateAgent(ctx context.Context, in NewAgent) (Agent, error) {
	id := NewID("agt")
	now := Now()
	var started any
	if in.Started {
		started = now
	}
	var tier any
	if in.Tier != nil {
		tier = string(*in.Tier)
	}
	var route RouteInfo
	if in.Route != nil {
		route = *in.Route
	}
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return Agent{}, err
	}
	defer func() { _ = tx.Rollback() }()
	sid := in.SessionID
	if sid == "" && in.ParentID != nil {
		// A sub-agent works in the session of the agent that spawned it.
		_ = tx.QueryRowContext(ctx, `SELECT session_id FROM agents WHERE id = ?`, *in.ParentID).Scan(&sid)
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO agents (id, parent_id, depth, role, title, task, model, tier, status, spawn_tool_use_id, created_at, started_at,
			route_reason, route_band, route_request_id, route_choice, session_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, in.ParentID, in.Depth, in.Role, in.Title, in.Task, in.Model, tier, string(in.Status), in.SpawnToolUseID, now, started,
		nullable(route.Reason), nullable(route.Band), nullable(route.RequestID), nullable(route.Choice), sid)
	if err != nil {
		return Agent{}, err
	}
	if err := touchTx(ctx, tx, now); err != nil {
		return Agent{}, err
	}
	if err := tx.Commit(); err != nil {
		return Agent{}, err
	}
	a := Agent{
		ID:             id,
		ProjectID:      d.id,
		ParentID:       copyStrPtr(in.ParentID),
		Depth:          in.Depth,
		Role:           in.Role,
		Title:          in.Title,
		Task:           in.Task,
		Model:          in.Model,
		Tier:           copyTierPtr(in.Tier),
		Status:         in.Status,
		SpawnToolUseID: copyStrPtr(in.SpawnToolUseID),
		CreatedAt:      now,
		RouteReason:    nonEmptyPtr(route.Reason),
		RouteBand:      nonEmptyPtr(route.Band),
		RouteRequestID: nonEmptyPtr(route.RequestID),
		RouteChoice:    nonEmptyPtr(route.Choice),
		SessionID:      sid,
	}
	if in.Started {
		s := now
		a.StartedAt = &s
	}
	return a, nil
}

// HasAgent reports whether an agent row exists without running usage subqueries.
func (d *DB) HasAgent(ctx context.Context, id string) (bool, error) {
	var exists int
	err := d.ro().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM agents WHERE id = ?)`, id).Scan(&exists)
	return exists == 1, err
}

func (d *DB) Agent(ctx context.Context, id string) (Agent, error) {
	a, err := d.scanAgent(d.ro().QueryRowContext(ctx, agentSelect+` WHERE a.id = ?`, id))
	if err == sql.ErrNoRows {
		return a, ErrNotFound
	}
	return a, err
}

func (d *DB) Agents(ctx context.Context) ([]Agent, error) {
	rows, err := d.ro().QueryContext(ctx, agentSelect+` WHERE a.rewound_at IS NULL ORDER BY a.rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Agent{}
	for rows.Next() {
		a, err := d.scanAgent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// RunningAgents returns only non-rewound agents currently marked status='running',
// using the agents_running partial index without scanning completed agents or usage rows.
func (d *DB) RunningAgents(ctx context.Context) ([]Agent, error) {
	rows, err := d.ro().QueryContext(ctx, `SELECT a.id, a.parent_id, a.depth, a.role, a.title, a.task, a.model, a.tier, a.status, a.result, a.error,
		a.spawn_tool_use_id, a.input_tokens, a.output_tokens, a.created_at, a.started_at, a.finished_at,
		a.context_used, a.context_size, a.route_reason, a.route_band, a.route_request_id, a.route_choice,
		NULL, NULL, a.plan_json, a.error_hint, a.session_id
		FROM agents a WHERE a.status = 'running' AND a.rewound_at IS NULL ORDER BY a.rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Agent{}
	for rows.Next() {
		a, err := d.scanAgent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// AgentSessionMeta holds the fields needed to compute CanMessage/MessageBlocked for
// an agent session in batch without N+1 db.Agent/db.HasMessages/db.SessionACPOf queries.
type AgentSessionMeta struct {
	SessionID   string
	AgentID     string
	AgentExists bool
	Model       string
	Status      AgentStatus
	HasMessages bool
	HasACP      bool
}

// AgentSessionMetas batch-loads agent status, model, stored-message presence, and ACP
// session presence for the given agent session IDs in a single SQLite query.
func (d *DB) AgentSessionMetas(ctx context.Context, sessionIDs []string) (map[string]AgentSessionMeta, error) {
	out := make(map[string]AgentSessionMeta, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return out, nil
	}
	const chunkSize = 400
	for start := 0; start < len(sessionIDs); start += chunkSize {
		end := min(start+chunkSize, len(sessionIDs))
		chunk := sessionIDs[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		q := `SELECT s.id, s.agent_id,
			(a.id IS NOT NULL),
			COALESCE(a.model, ''),
			COALESCE(a.status, ''),
			CASE WHEN a.id IS NOT NULL THEN EXISTS(SELECT 1 FROM messages m WHERE m.agent_id = a.id AND m.rewound_at IS NULL) ELSE 0 END,
			(COALESCE(s.acp_session_id, '') != '')
			FROM sessions s
			LEFT JOIN agents a ON a.id = s.agent_id
			WHERE s.id IN (?` + strings.Repeat(`,?`, len(chunk)-1) + `)`
		rows, err := d.ro().QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var m AgentSessionMeta
			var status string
			if err := rows.Scan(&m.SessionID, &m.AgentID, &m.AgentExists, &m.Model, &status, &m.HasMessages, &m.HasACP); err != nil {
				_ = rows.Close()
				return nil, err
			}
			m.Status = AgentStatus(status)
			out[m.SessionID] = m
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// AgentCount is how many agents the project has (rewound rows excluded).
func (d *DB) AgentCount(ctx context.Context) (int, error) {
	var n int
	err := d.ro().QueryRowContext(ctx, `SELECT COUNT(*) FROM agents WHERE rewound_at IS NULL`).Scan(&n)
	return n, err
}

// Orchestrator returns the root agent of the project's default session (schema 15: every main session has
// its own root; the default's is the project's original orchestrator row).
func (d *DB) Orchestrator(ctx context.Context) (Agent, error) {
	return d.RootAgent(ctx, "")
}

// Roots lists the root agents of the project (one per main session that has run), oldest first.
func (d *DB) Roots(ctx context.Context) ([]Agent, error) {
	rows, err := d.ro().QueryContext(ctx, agentSelect+` WHERE a.parent_id IS NULL AND a.rewound_at IS NULL ORDER BY a.rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Agent{}
	for rows.Next() {
		a, err := d.scanAgent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (d *DB) UpdateAgent(ctx context.Context, id string, p AgentPatch) (Agent, error) {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return Agent{}, err
	}
	defer func() { _ = tx.Rollback() }()
	set := newSetter()
	if p.Reset {
		set.add("result", nil)
		set.add("error", nil)
		set.add("finished_at", nil)
		set.add("plan_json", nil)
		set.add("error_hint", nil)
	}
	if p.Status != nil {
		set.add("status", string(*p.Status))
	}
	set.str("model", p.Model)
	set.str("result", p.Result)
	set.str("error", p.Error)
	set.str("error_hint", p.ErrorHint)
	set.str("started_at", p.StartedAt)
	set.str("finished_at", p.FinishedAt)
	if err := set.exec(ctx, tx, "agents", "id = ?", id); err != nil {
		return Agent{}, err
	}
	a, err := d.scanAgent(tx.QueryRowContext(ctx, agentSelect+` WHERE a.id = ?`, id))
	if err == sql.ErrNoRows {
		return Agent{}, ErrNotFound
	}
	if err != nil {
		return Agent{}, err
	}
	now := Now()
	if a.ParentID != nil {
		end := now
		if a.FinishedAt != nil {
			end = *a.FinishedAt
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sessions SET state = ?, model = ?, ended_at = ? WHERE kind = 'agent' AND agent_id = ?`,
			agentSessionState(a.Status), a.Model, end, id); err != nil {
			// Best effort (the agent row is the source of truth), but a session list showing a stale state must be traceable.
			slog.Warn("sync agent session state", "project", d.id, "agent", id, "state", agentSessionState(a.Status), "err", err)
		}
	}
	if err := touchTx(ctx, tx, now); err != nil {
		return Agent{}, err
	}
	if err := tx.Commit(); err != nil {
		return Agent{}, err
	}
	return a, nil
}

// RecoverInterrupted settles agents left running by a previous process.
// On a cleanly idle project it avoids opening any write transaction.
func (d *DB) RecoverInterrupted(ctx context.Context) error {
	var hasRunning, hasWorking, hasQueued int
	if err := d.ro().QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM agents WHERE status = 'running'),
		EXISTS(SELECT 1 FROM sessions WHERE kind = 'agent' AND state = 'working'),
		EXISTS(SELECT 1 FROM sessions s WHERE s.kind = 'main' AND s.queue_paused = 0 AND EXISTS (SELECT 1 FROM queue q WHERE q.session_id = s.id))`).
		Scan(&hasRunning, &hasWorking, &hasQueued); err != nil {
		return err
	}
	if hasRunning == 0 && hasWorking == 0 && hasQueued == 0 {
		return nil
	}
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	now := Now()
	if hasRunning != 0 {
		if _, err := tx.ExecContext(ctx,
			`UPDATE agents SET status = 'idle' WHERE parent_id IS NULL AND status = 'running'`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE agents SET status = 'failed', error = 'interrupted', finished_at = ? WHERE status = 'running'`, now); err != nil {
			return err
		}
	}
	if hasWorking != 0 {
		if _, err := tx.ExecContext(ctx,
			`UPDATE sessions SET state = 'failed', ended_at = ? WHERE kind = 'agent' AND state = 'working'`, now); err != nil {
			return err
		}
	}
	if hasQueued != 0 {
		// Queued messages survive a restart but never run on their own after one:
		// the turn they waited for was cut short. Each session's queue is paused on its own.
		if _, err := tx.ExecContext(ctx,
			`UPDATE sessions SET queue_paused = 1 WHERE kind = 'main' AND queue_paused = 0 AND EXISTS (SELECT 1 FROM queue q WHERE q.session_id = sessions.id)`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// SetPlan stores the agent's latest plan (an ACP plan update replaces the whole
// plan); an empty plan clears it.
func (d *DB) SetPlan(ctx context.Context, id string, plan []PlanEntry) (Agent, error) {
	var val any
	if len(plan) > 0 {
		b, err := json.Marshal(plan)
		if err != nil {
			return Agent{}, err
		}
		val = string(b)
	}
	res, err := d.sql.ExecContext(ctx, `UPDATE agents SET plan_json = ? WHERE id = ?`, val, id)
	if err != nil {
		return Agent{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Agent{}, ErrNotFound
	}
	return d.Agent(ctx, id)
}
