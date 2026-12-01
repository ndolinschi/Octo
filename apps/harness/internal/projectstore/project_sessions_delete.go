package projectstore

// Deleting one session or all of them.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// DeleteSession removes a session: for a main session its exchanges, the orchestrator messages stored in it, its
// compaction rows and the agent sessions it started (their agents are hidden like a rewound one, their messages
// removed), all of them from the search index too. The current main session cannot be deleted
// (ErrSessionCurrent). It returns the ids of every session removed, the children first.
func (d *DB) DeleteSession(ctx context.Context, id string) ([]string, error) {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	var kind, agentID string
	var current bool
	if err := tx.QueryRowContext(ctx, `SELECT kind, agent_id, current FROM sessions WHERE id = ?`, id).Scan(&kind, &agentID, &current); errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	if kind == KindMain && current {
		return nil, ErrSessionCurrent
	}
	removed := []string{}
	dropAgent := func(sid, aid string) error {
		rows, err := tx.QueryContext(ctx, `SELECT id FROM messages WHERE agent_id = ?`, aid)
		if err != nil {
			return err
		}
		var ids []int64
		for rows.Next() {
			var m int64
			if err := rows.Scan(&m); err != nil {
				_ = rows.Close()
				return err
			}
			ids = append(ids, m)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		for _, m := range ids {
			if err := delDoc(ctx, tx, DocMessage, itoa(m)); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM messages WHERE agent_id = ?`, aid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE agents SET rewound_at = ? WHERE id = ? AND rewound_at IS NULL`, Now(), aid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE id = ?`, sid); err != nil {
			return err
		}
		removed = append(removed, sid)
		return nil
	}
	if kind == KindAgent {
		if err := dropAgent(id, agentID); err != nil {
			return nil, err
		}
		return removed, tx.Commit()
	}
	crows, err := tx.QueryContext(ctx, `SELECT id, agent_id FROM sessions WHERE kind = 'agent' AND parent_session_id = ?`, id)
	if err != nil {
		return nil, err
	}
	type child struct{ sid, aid string }
	var kids []child
	for crows.Next() {
		var c child
		if err := crows.Scan(&c.sid, &c.aid); err != nil {
			_ = crows.Close()
			return nil, err
		}
		kids = append(kids, c)
	}
	if err := crows.Close(); err != nil {
		return nil, err
	}
	for _, c := range kids {
		if err := dropAgent(c.sid, c.aid); err != nil {
			return nil, err
		}
	}
	exs, err := tx.QueryContext(ctx, `SELECT id FROM exchanges WHERE session_id = ?`, id)
	if err != nil {
		return nil, err
	}
	var exIDs []string
	for exs.Next() {
		var e string
		if err := exs.Scan(&e); err != nil {
			_ = exs.Close()
			return nil, err
		}
		exIDs = append(exIDs, e)
	}
	if err := exs.Close(); err != nil {
		return nil, err
	}
	for _, e := range exIDs {
		if err := delDoc(ctx, tx, DocExchange, e); err != nil {
			return nil, err
		}
	}
	mrows, err := tx.QueryContext(ctx, `SELECT id FROM messages WHERE session_id = ?`, id)
	if err != nil {
		return nil, err
	}
	var msgIDs []int64
	for mrows.Next() {
		var m int64
		if err := mrows.Scan(&m); err != nil {
			_ = mrows.Close()
			return nil, err
		}
		msgIDs = append(msgIDs, m)
	}
	if err := mrows.Close(); err != nil {
		return nil, err
	}
	for _, m := range msgIDs {
		if err := delDoc(ctx, tx, DocMessage, itoa(m)); err != nil {
			return nil, err
		}
	}
	// The session's own root agent is hidden like a rewound one (its messages go with the session's).
	if _, err := tx.ExecContext(ctx, `UPDATE agents SET rewound_at = ? WHERE id = (SELECT root_agent_id FROM sessions WHERE id = ?)
		AND rewound_at IS NULL AND NOT EXISTS (SELECT 1 FROM sessions o WHERE o.id != ? AND o.root_agent_id = agents.id)`, Now(), id, id); err != nil {
		return nil, err
	}
	for _, q := range []string{
		`DELETE FROM exchanges WHERE session_id = ?`, `DELETE FROM messages WHERE session_id = ?`,
		`DELETE FROM compactions WHERE session_id = ?`, `DELETE FROM session_reports WHERE session_id = ?`,
		`DELETE FROM queue WHERE session_id = ?`, `DELETE FROM sessions WHERE id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, q, id); err != nil {
			return nil, err
		}
	}
	return append(removed, id), tx.Commit()
}

// DeleteAllSessions removes every session (main and agent), its exchanges, messages, compactions, queues, plans,
// ACP bindings, coordination state, and message/exchange search documents, then resets the project to a single
// fresh idle default session (keeping notes, memory files, tasks, changes, approval rules, secrets, and usage).
func (d *DB) DeleteAllSessions(ctx context.Context) (deleted int, removedIDs []string, def SessionInfo, err error) {
	role, title, model := OrchestratorRole, "", ""
	var tier sql.NullString
	if err := d.sql.QueryRowContext(ctx, `SELECT role, title, model, tier FROM agents WHERE id = (
		SELECT root_agent_id FROM sessions WHERE kind = 'main' AND current = 1 LIMIT 1
	)`).Scan(&role, &title, &model, &tier); err != nil {
		_ = d.sql.QueryRowContext(ctx, `SELECT role, title, model, tier FROM agents WHERE parent_id IS NULL ORDER BY rowid LIMIT 1`).Scan(&role, &title, &model, &tier)
	}
	if role == "" {
		role = OrchestratorRole
	}
	var tierPtr *Tier
	if tier.Valid {
		v := Tier(tier.String)
		tierPtr = &v
	}

	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return 0, nil, def, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE kind = 'main' AND (
		current = 0 OR title != '' OR reason != ''
		OR EXISTS (SELECT 1 FROM exchanges x WHERE x.session_id = sessions.id)
		OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)
	)`).Scan(&deleted); err != nil {
		return 0, nil, def, err
	}

	srows, err := tx.QueryContext(ctx, `SELECT id FROM sessions`)
	if err != nil {
		return 0, nil, def, err
	}
	for srows.Next() {
		var id string
		if err := srows.Scan(&id); err != nil {
			_ = srows.Close()
			return 0, nil, def, err
		}
		removedIDs = append(removedIDs, id)
	}
	if err := srows.Close(); err != nil {
		return 0, nil, def, err
	}

	drows, err := tx.QueryContext(ctx, `SELECT id FROM search_docs WHERE kind IN (?, ?)`, DocMessage, DocExchange)
	if err != nil {
		return 0, nil, def, err
	}
	var docIDs []int64
	for drows.Next() {
		var id int64
		if err := drows.Scan(&id); err != nil {
			_ = drows.Close()
			return 0, nil, def, err
		}
		docIDs = append(docIDs, id)
	}
	if err := drows.Close(); err != nil {
		return 0, nil, def, err
	}
	for _, id := range docIDs {
		for _, t := range []string{"search_u", "search_t", "search_s"} {
			if _, err := tx.ExecContext(ctx, `DELETE FROM `+t+` WHERE rowid = ?`, id); err != nil {
				return 0, nil, def, err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM search_docs WHERE kind IN (?, ?)`, DocMessage, DocExchange); err != nil {
		return 0, nil, def, err
	}

	for _, table := range []string{
		"exchanges", "messages", "compactions", "partials", "turn_alive",
		"context_receipts", "session_reports", "session_declarations",
		"file_claims", "session_messages", "queue", "acp_sessions",
		"plans", "agents", "sessions",
	} {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+table); err != nil {
			return 0, nil, def, fmt.Errorf("clear %s: %w", table, err)
		}
	}

	defaultSID, rootID, now := NewID("ses"), NewID("agt"), Now()
	if _, err := tx.ExecContext(ctx, `INSERT INTO agents (id, parent_id, depth, role, title, task, model, tier, status, created_at, session_id)
		VALUES (?, NULL, 0, ?, ?, '', ?, ?, 'idle', ?, ?)`, rootID, role, title, model, tierValue(tierPtr), now, defaultSID); err != nil {
		return 0, nil, def, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason, kind, current, title_edited,
		workspace_id, memory_mode, mode, root_agent_id, model) VALUES (?, '', ?, ?, 0, '', 'main', 1, 0, ?, 'on', '', ?, '')`,
		defaultSID, now, now, SharedWorkspace, rootID); err != nil {
		return 0, nil, def, err
	}
	if err := tx.Commit(); err != nil {
		return 0, nil, def, err
	}
	if err := d.Touch(ctx); err != nil {
		return 0, nil, def, err
	}
	def, err = d.SessionInfoOf(ctx, defaultSID)
	return deleted, removedIDs, def, err
}
