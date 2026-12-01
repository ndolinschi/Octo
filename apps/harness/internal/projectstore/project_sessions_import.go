package projectstore

// Importing a main session from another tool.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

// ImportTurn is a user or assistant text turn to write into an imported session.
type ImportTurn struct {
	Role      string
	Text      string
	Timestamp string
	Model     string
}

// ImportSessionInput describes an external session to record in this project.
type ImportSessionInput struct {
	Provider   string
	ExternalID string
	Title      string
	Model      string
	StartedAt  string
	EndedAt    string
	Turns      []ImportTurn
}

// ImportedSources returns keys "<provider>:<external_id>" already imported into this project.
func (d *DB) ImportedSources(ctx context.Context) (map[string]bool, error) {
	rows, err := d.sql.QueryContext(ctx, `SELECT reason FROM sessions WHERE kind = 'main' AND reason LIKE 'import:%'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var reason string
		if err := rows.Scan(&reason); err != nil {
			return nil, err
		}
		if key, ok := strings.CutPrefix(reason, "import:"); ok && key != "" {
			out[key] = true
		}
	}
	return out, rows.Err()
}

// ImportMainSession inserts an external session (messages + exchanges + search documents) without changing the
// project's default session. Returns imported=false when that external session is already present.
func (d *DB) ImportMainSession(ctx context.Context, in ImportSessionInput) (info SessionInfo, imported bool, err error) {
	reason := "import:" + strings.TrimSpace(in.Provider) + ":" + strings.TrimSpace(in.ExternalID)
	var existing string
	err = d.sql.QueryRowContext(ctx, `SELECT id FROM sessions WHERE kind = 'main' AND reason = ? LIMIT 1`, reason).Scan(&existing)
	if err == nil && existing != "" {
		info, err = d.SessionInfoOf(ctx, existing)
		return info, false, err
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return info, false, err
	}

	def, err := d.RootAgent(ctx, "")
	if err != nil {
		return info, false, err
	}
	now := Now()
	startedAt := strings.TrimSpace(in.StartedAt)
	if startedAt == "" {
		startedAt = now
	}
	endedAt := strings.TrimSpace(in.EndedAt)
	if endedAt == "" {
		endedAt = startedAt
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = "Imported session"
	}
	model := strings.TrimSpace(in.Model)
	agentModel := model
	if agentModel == "" {
		agentModel = def.Model
	}

	sid, root := NewID("ses"), NewID("agt")
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return info, false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := ensureCurrentMain(ctx, tx); err != nil {
		return info, false, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO agents (id, parent_id, depth, role, title, task, model, tier, status, created_at, started_at, finished_at, session_id)
		VALUES (?, NULL, 0, ?, ?, '', ?, ?, 'completed', ?, ?, ?, ?)`,
		root, def.Role, def.Title, agentModel, tierValue(def.Tier), startedAt, startedAt, endedAt, sid); err != nil {
		return info, false, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason, kind, current, title_edited,
		workspace_id, memory_mode, mode, root_agent_id, model) VALUES (?, ?, ?, ?, 1, ?, 'main', 0, 1, ?, 'on', '', ?, ?)`,
		sid, title, startedAt, endedAt, reason, SharedWorkspace, root, model); err != nil {
		return info, false, err
	}

	type pendingExchange struct {
		turnID    int64
		request   string
		startedAt string
		model     string
	}
	var pending *pendingExchange
	flushExchange := func(msgID int64, answer string) error {
		if pending == nil {
			return nil
		}
		ex := Exchange{
			ID:        NewID("exc"),
			SessionID: sid,
			TurnID:    pending.turnID,
			MessageID: msgID,
			Request:   pending.request,
			Answer:    answer,
			Status:    ExchangeCompleted,
			StartedAt: pending.startedAt,
			Model:     pending.model,
			Files:     []string{},
			Agents:    []string{},
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO exchanges (`+exchangeCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
			ex.ID, ex.SessionID, ex.TurnID, ex.MessageID, ex.Request, ex.Answer, false, ex.Status, ex.StartedAt, 0,
			ex.Model, "[]", "[]", 0, 0, nil, "", false, ""); err != nil {
			return err
		}
		doc := exchangeDoc(ex, d.scrub)
		if err := putDoc(ctx, tx, doc); err != nil {
			return err
		}
		pending = nil
		return nil
	}

	for _, t := range in.Turns {
		txt := strings.TrimSpace(t.Text)
		if txt == "" {
			continue
		}
		role := t.Role
		if role != "user" && role != "assistant" {
			continue
		}
		ts := strings.TrimSpace(t.Timestamp)
		if ts == "" {
			ts = startedAt
		}
		raw, err := json.Marshal([]map[string]string{{"type": "text", "text": txt}})
		if err != nil {
			return info, false, err
		}
		res, err := tx.ExecContext(ctx,
			`INSERT INTO messages (agent_id, role, content_json, created_at, command, session_id) VALUES (?, ?, ?, ?, '', ?)`,
			root, role, string(raw), ts, sid)
		if err != nil {
			return info, false, err
		}
		msgID, err := res.LastInsertId()
		if err != nil {
			return info, false, err
		}
		turnModel := strings.TrimSpace(t.Model)
		if turnModel == "" {
			turnModel = agentModel
		}
		if role == "user" {
			if err := flushExchange(0, ""); err != nil {
				return info, false, err
			}
			pending = &pendingExchange{turnID: msgID, request: txt, startedAt: ts, model: turnModel}
		} else if pending != nil {
			if err := flushExchange(msgID, txt); err != nil {
				return info, false, err
			}
		}
	}
	if err := flushExchange(0, ""); err != nil {
		return info, false, err
	}

	if err := tx.Commit(); err != nil {
		return info, false, err
	}
	if err := d.Touch(ctx); err != nil {
		return info, false, err
	}
	info, err = d.SessionInfoOf(ctx, sid)
	return info, true, err
}
