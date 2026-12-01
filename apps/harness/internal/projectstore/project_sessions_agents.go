package projectstore

// Agent sessions, session messages, the ACP binding and session reports.

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
)

// CreateAgentSession records the session of a sub-agent, linked to the main session whose turn spawned it.
func (d *DB) CreateAgentSession(ctx context.Context, a Agent, parent string, turnID int64) (SessionInfo, error) {
	if parent == "" {
		var err error
		if parent, err = ensureCurrentMain(ctx, d.sql); err != nil {
			return SessionInfo{}, err
		}
	}
	id := NewID("ses")
	end := a.CreatedAt
	if a.FinishedAt != nil {
		end = *a.FinishedAt
	}
	if _, err := d.sql.ExecContext(ctx, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason, kind, parent_session_id, agent_id, state, model, turn_id)
		VALUES (?, ?, ?, ?, 1, '', 'agent', ?, ?, ?, ?, ?)`,
		id, a.Title, a.CreatedAt, end, parent, a.ID, agentSessionState(a.Status), a.Model, turnID); err != nil {
		return SessionInfo{}, err
	}
	return d.SessionInfoOf(ctx, id)
}

// syncAgentSession mirrors an agent's status and model on its session.
func (d *DB) syncAgentSession(ctx context.Context, id string) {
	a, err := d.Agent(ctx, id)
	if err != nil || a.ParentID == nil {
		return
	}
	end := Now()
	if a.FinishedAt != nil {
		end = *a.FinishedAt
	}
	if _, err := d.sql.ExecContext(ctx, `UPDATE sessions SET state = ?, model = ?, ended_at = ? WHERE kind = 'agent' AND agent_id = ?`,
		agentSessionState(a.Status), a.Model, end, id); err != nil {
		// Best effort (the agent row is the source of truth), but a session list showing a stale state must be traceable.
		slog.Warn("sync agent session state", "project", d.id, "agent", id, "state", agentSessionState(a.Status), "err", err)
	}
}

// SessionMessages returns the messages of a session: for a main session the orchestrator messages stored in
// it (rewound ones left out), for an agent session the agent's own.
func (d *DB) SessionMessages(ctx context.Context, id string) ([]Message, error) {
	info, err := d.SessionInfoOf(ctx, id)
	if err != nil {
		return nil, err
	}
	if info.Kind == KindAgent {
		return d.Messages(ctx, info.AgentID)
	}
	if info.RootAgentID == "" {
		return []Message{}, nil // never ran since schema 15 and held no messages before it
	}
	all, err := d.Messages(ctx, info.RootAgentID)
	if err != nil {
		return nil, err
	}
	out := all[:0:0]
	for _, m := range all {
		if m.SessionID == id {
			out = append(out, m)
		}
	}
	return out, nil
}

// LastSessionMessages returns up to the newest limit messages (oldest-first) of a session
// without deserializing the entire transcript.
func (d *DB) LastSessionMessages(ctx context.Context, id string, limit int) ([]Message, error) {
	if limit <= 0 {
		limit = 1
	}
	info, err := d.SessionInfoOf(ctx, id)
	if err != nil {
		return nil, err
	}
	var (
		rows    *sql.Rows
		agentID string
	)
	if info.Kind == KindAgent {
		agentID = info.AgentID
		rows, err = d.sql.QueryContext(ctx,
			`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms
			 FROM messages
			 WHERE agent_id = ? AND rewound_at IS NULL
			 ORDER BY id DESC
			 LIMIT ?`, agentID, limit)
	} else {
		if info.RootAgentID == "" {
			return []Message{}, nil
		}
		agentID = info.RootAgentID
		rows, err = d.sql.QueryContext(ctx,
			`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms
			 FROM messages
			 WHERE agent_id = ? AND session_id = ? AND rewound_at IS NULL
			 ORDER BY id DESC
			 LIMIT ?`, agentID, id, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Message, 0, limit)
	for rows.Next() {
		var mid int64
		var role, content, created, command, sid, toolMs string
		var stopped bool
		if err := rows.Scan(&mid, &role, &content, &created, &stopped, &command, &sid, &toolMs); err != nil {
			return nil, err
		}
		m := newMessage(mid, agentID, role, []byte(content), created)
		m.Stopped, m.Command, m.SessionID = stopped, command, sid
		applyToolMs(m.Content, toolMs)
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Reverse to oldest-first to match SessionMessages ordering.
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

// SessionACP is the ACP session an agent kept for a session.
type SessionACP struct{ Agent, Model, SessionID string }

// SetSessionACP remembers the ACP session an agent opened for a session (resume uses session/load with it).
func (d *DB) SetSessionACP(ctx context.Context, id string, a SessionACP) error {
	_, err := d.sql.ExecContext(ctx, `UPDATE sessions SET acp_agent = ?, acp_model = ?, acp_session_id = ? WHERE id = ?`, a.Agent, a.Model, a.SessionID, id)
	return err
}

// SessionACPOf returns the ACP session kept for a session (ok false when none).
func (d *DB) SessionACPOf(ctx context.Context, id string) (SessionACP, bool, error) {
	var a SessionACP
	err := d.sql.QueryRowContext(ctx, `SELECT acp_agent, acp_model, acp_session_id FROM sessions WHERE id = ?`, id).Scan(&a.Agent, &a.Model, &a.SessionID)
	if errors.Is(err, sql.ErrNoRows) {
		return a, false, nil
	}
	return a, err == nil && a.SessionID != "", err
}

// SessionReport is a note an agent session's answer left for the orchestrator.
type SessionReport struct {
	ID            int64
	FromSessionID string
	Text          string
	CreatedAt     string
}

// AddSessionReport queues a note for the orchestrator of a main session: it is handed over at that session's next turn.
func (d *DB) AddSessionReport(ctx context.Context, mainSession, fromSession, text string) error {
	_, err := d.sql.ExecContext(ctx, `INSERT INTO session_reports (session_id, from_session_id, text, created_at) VALUES (?,?,?,?)`, mainSession, fromSession, text, Now())
	return err
}

// TakeSessionReports returns the undelivered notes of a main session, oldest first, and marks them delivered.
func (d *DB) TakeSessionReports(ctx context.Context, mainSession string) ([]SessionReport, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT id, from_session_id, text, created_at FROM session_reports WHERE session_id = ? AND delivered_at IS NULL ORDER BY id`, mainSession)
	if err != nil {
		return nil, err
	}
	var out []SessionReport
	for rows.Next() {
		var r SessionReport
		if err := rows.Scan(&r.ID, &r.FromSessionID, &r.Text, &r.CreatedAt); err != nil {
			_ = rows.Close()
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for _, r := range out {
		if _, err := d.sql.ExecContext(ctx, `UPDATE session_reports SET delivered_at = ? WHERE id = ?`, Now(), r.ID); err != nil {
			return nil, err
		}
	}
	return out, nil
}
