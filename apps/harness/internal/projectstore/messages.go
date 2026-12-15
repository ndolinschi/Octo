package projectstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

// Message is a stored turn. Content is the normalized view of Raw.
type Message struct {
	ID        int64          `json:"id"`
	AgentID   string         `json:"agent_id"`
	Role      string         `json:"role"`
	Content   []ContentBlock `json:"content"`
	CreatedAt string         `json:"created_at"`
	// Stopped marks an assistant message cut short: the turn was cancelled, its
	// stream broke off (failed), or the harness stopped while it streamed (kept
	// from its checkpoint at the next start).
	Stopped bool `json:"stopped,omitempty"`
	// Command is the name of the agent slash command a user message ran ("" for plain text).
	Command string `json:"command,omitempty"`
	// SessionID is the main session an orchestrator message was stored in ("" for other agents' messages).
	SessionID string          `json:"session_id,omitempty"`
	Raw       json.RawMessage `json:"-"`
}

func (d *DB) AppendMessage(ctx context.Context, agentID, role string, contentJSON []byte) (Message, error) {
	return d.AppendMessageCommand(ctx, agentID, role, contentJSON, "")
}

// AppendMessageCommand is AppendMessage for a user message that runs the agent's slash command.
func (d *DB) AppendMessageCommand(ctx context.Context, agentID, role string, contentJSON []byte, command string) (Message, error) {
	now := Now()
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return Message{}, err
	}
	defer func() { _ = tx.Rollback() }()
	sid := ""
	if isOrchestrator(ctx, tx, agentID) {
		if sid, err = sessionOfRoot(ctx, tx, agentID); err != nil {
			return Message{}, err
		}
	} else if _, err := tx.ExecContext(ctx, `UPDATE sessions SET ended_at = ? WHERE kind = 'agent' AND agent_id = ?`, now, agentID); err != nil {
		return Message{}, err
	}
	res, err := tx.ExecContext(ctx,
		`INSERT INTO messages (agent_id, role, content_json, created_at, command, session_id) VALUES (?, ?, ?, ?, ?, ?)`,
		agentID, role, string(contentJSON), now, command, sid)
	if err != nil {
		return Message{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return Message{}, err
	}
	// The user and assistant texts are searchable; tool output is not. The
	// index is written in the same transaction as the message.
	if role == "user" || role == "assistant" {
		if text := messageText(contentJSON); text != "" {
			if err := putDoc(ctx, tx, messageDoc(id, role, d.scrub(text), now)); err != nil {
				return Message{}, err
			}
		}
	}
	if err := touchTx(ctx, tx, now); err != nil {
		return Message{}, err
	}
	if err := tx.Commit(); err != nil {
		return Message{}, err
	}
	m := newMessage(id, agentID, role, contentJSON, now)
	m.Command, m.SessionID = command, sid
	return m, nil
}

// HasMessages reports whether an agent has at least one non-rewound stored message,
// without loading or deserializing message transcripts.
func (d *DB) HasMessages(ctx context.Context, agentID string) (bool, error) {
	var exists int
	err := d.ro().QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM messages WHERE agent_id = ? AND rewound_at IS NULL)`,
		agentID,
	).Scan(&exists)
	return exists == 1, err
}

// FilterRootMessageIDs returns the subset of ids that belong to a root agent
// (parent_id IS NULL), in a single batched query without loading content_json.
func (d *DB) FilterRootMessageIDs(ctx context.Context, ids []int64) (map[int64]bool, error) {
	out := make(map[int64]bool, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	q := `SELECT m.id FROM messages m JOIN agents a ON a.id = m.agent_id WHERE m.id IN (?` + strings.Repeat(`,?`, len(ids)-1) + `) AND a.parent_id IS NULL`
	rows, err := d.ro().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

// LiveMessages is Messages without what a clear left behind: the messages of
// the agent's current conversation, the ones requests are built from.
func (d *DB) LiveMessages(ctx context.Context, agentID string) ([]Message, error) {
	sid, err := d.scopeSession(ctx, agentID)
	if err != nil {
		return nil, err
	}
	upto, err := d.latestClearUptoForSession(ctx, agentID, sid)
	if err != nil {
		return nil, err
	}
	var rows *sql.Rows
	if sid != "" {
		rows, err = d.ro().QueryContext(ctx,
			`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms
			 FROM messages
			 WHERE agent_id = ? AND id > ? AND session_id = ? AND rewound_at IS NULL
			 ORDER BY id`, agentID, upto, sid)
	} else {
		rows, err = d.ro().QueryContext(ctx,
			`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms
			 FROM messages
			 WHERE agent_id = ? AND id > ? AND rewound_at IS NULL
			 ORDER BY id`, agentID, upto)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMessages(rows, agentID)
}

// MessagesForSession returns the non-rewound messages of agentID stored in sessionID, oldest first.
func (d *DB) MessagesForSession(ctx context.Context, agentID, sessionID string) ([]Message, error) {
	rows, err := d.ro().QueryContext(ctx,
		`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms
		 FROM messages
		 WHERE agent_id = ? AND session_id = ? AND rewound_at IS NULL
		 ORDER BY id`, agentID, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMessages(rows, agentID)
}

func (d *DB) Messages(ctx context.Context, agentID string) ([]Message, error) {
	rows, err := d.ro().QueryContext(ctx,
		`SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms FROM messages WHERE agent_id = ? AND rewound_at IS NULL ORDER BY id`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMessages(rows, agentID)
}

func scanMessages(rows *sql.Rows, agentID string) ([]Message, error) {
	out := []Message{}
	for rows.Next() {
		var id int64
		var role, created, command, sid, toolMs string
		var raw []byte
		var stopped bool
		if err := rows.Scan(&id, &role, &raw, &created, &stopped, &command, &sid, &toolMs); err != nil {
			return nil, err
		}
		m := newMessage(id, agentID, role, raw, created)
		m.Stopped, m.Command, m.SessionID = stopped, command, sid
		applyToolMs(m.Content, toolMs)
		out = append(out, m)
	}
	return out, rows.Err()
}

func newMessage(id int64, agentID, role string, raw []byte, created string) Message {
	return Message{
		ID: id, AgentID: agentID, Role: role, CreatedAt: created,
		Raw: raw, Content: NormalizeContent(raw),
	}
}

// ToolDurations maps a tool call's id to how long it ran, in milliseconds.
type ToolDurations map[string]int64

// SetToolDurations stores how long the calls answered by tool-result message id ran
// (the run card's step times). Only ids the message answers are kept; an empty map
// leaves the row as it was.
func (d *DB) SetToolDurations(ctx context.Context, id int64, ms ToolDurations) error {
	if len(ms) == 0 {
		return nil
	}
	body, err := json.Marshal(ms)
	if err != nil {
		return err
	}
	_, err = d.sql.ExecContext(ctx, `UPDATE messages SET tool_ms = ? WHERE id = ?`, string(body), id)
	return err
}

// ApplyToolDurations sets DurationMs on the tool_result blocks of content that ms times.
func ApplyToolDurations(content []ContentBlock, ms ToolDurations) {
	for i := range content {
		b := &content[i]
		if b.Type != "tool_result" || b.ToolUseID == nil {
			continue
		}
		if v, ok := ms[*b.ToolUseID]; ok && v >= 0 {
			b.DurationMs = &v
		}
	}
}

// applyToolMs is ApplyToolDurations from the stored column (” or unreadable: nothing).
func applyToolMs(content []ContentBlock, stored string) {
	if stored == "" {
		return
	}
	var ms ToolDurations
	if json.Unmarshal([]byte(stored), &ms) != nil {
		return
	}
	ApplyToolDurations(content, ms)
}

// MarkStopped flags an assistant message as cut short (see Message.Stopped).
func (d *DB) MarkStopped(ctx context.Context, id int64) error {
	_, err := d.sql.ExecContext(ctx, `UPDATE messages SET stopped = 1 WHERE id = ?`, id)
	return err
}

// UpdateMessageContent replaces a stored message's content (a tool call whose
// input arrived after the call was announced). Only for messages that are not
// indexed (tool rows).
func (d *DB) UpdateMessageContent(ctx context.Context, id int64, contentJSON []byte) (Message, error) {
	res, err := d.sql.ExecContext(ctx, `UPDATE messages SET content_json = ? WHERE id = ?`, string(contentJSON), id)
	if err != nil {
		return Message{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Message{}, ErrNotFound
	}
	var agentID, role, created, command, sid string
	var stopped bool
	if err := d.sql.QueryRowContext(ctx, `SELECT agent_id, role, created_at, stopped, command, session_id FROM messages WHERE id = ?`, id).Scan(&agentID, &role, &created, &stopped, &command, &sid); err != nil {
		return Message{}, err
	}
	m := newMessage(id, agentID, role, contentJSON, created)
	m.Stopped, m.Command, m.SessionID = stopped, command, sid
	return m, nil
}

// LastMessage is the newest message of the agent; ErrNotFound when it has none.
func (d *DB) LastMessage(ctx context.Context, agentID string) (Message, error) {
	var id int64
	var role, content, created, command, sid string
	err := d.ro().QueryRowContext(ctx,
		`SELECT id, role, content_json, created_at, command, session_id FROM messages WHERE agent_id = ? AND rewound_at IS NULL ORDER BY id DESC LIMIT 1`, agentID).
		Scan(&id, &role, &content, &created, &command, &sid)
	if errors.Is(err, sql.ErrNoRows) {
		return Message{}, ErrNotFound
	}
	if err != nil {
		return Message{}, err
	}
	m := newMessage(id, agentID, role, []byte(content), created)
	m.Command, m.SessionID = command, sid
	return m, nil
}
