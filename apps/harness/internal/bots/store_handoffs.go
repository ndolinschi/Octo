package bots

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

const defaultHandoffsLimit = 50

const handoffSelectSQL = `
SELECT h.id, h.from_bot_id, COALESCE(fb.name, ''), h.to_bot_id, COALESCE(tb.name, ''),
       h.title, h.brief, h.artifact_paths_json, h.acceptance_criteria, h.status,
       h.request_message_id, h.response_message_id, h.result_summary,
       h.created_at, h.updated_at
FROM bot_handoffs h
LEFT JOIN bots fb ON fb.id = h.from_bot_id
LEFT JOIN bots tb ON tb.id = h.to_bot_id`

func scanHandoff(sc rowScanner) (BotHandoff, error) {
	var (
		h                  BotHandoff
		artifacts, status  string
		reqMsgID, resMsgID sql.NullInt64
	)
	err := sc.Scan(
		&h.ID, &h.FromBotID, &h.FromBotName, &h.ToBotID, &h.ToBotName,
		&h.Title, &h.Brief, &artifacts, &h.AcceptanceCriteria, &status,
		&reqMsgID, &resMsgID, &h.ResultSummary, &h.CreatedAt, &h.UpdatedAt,
	)
	if err != nil {
		return BotHandoff{}, err
	}
	h.ArtifactPaths = decodeStringSlice(artifacts)
	h.Status = HandoffStatus(status)
	h.RequestMessageID = ptrInt64(reqMsgID)
	h.ResponseMessageID = ptrInt64(resMsgID)
	return h, nil
}

func (s *Store) CreateHandoff(ctx context.Context, in CreateHandoffInput) (BotHandoff, error) {
	if strings.TrimSpace(in.FromBotID) == "" || strings.TrimSpace(in.ToBotID) == "" {
		return BotHandoff{}, fmt.Errorf("%w: from_bot_id and to_bot_id are required", ErrInvalid)
	}
	title := strings.TrimSpace(in.Title)
	brief := strings.TrimSpace(in.Brief)
	if title == "" || brief == "" {
		return BotHandoff{}, fmt.Errorf("%w: title and brief are required", ErrInvalid)
	}
	status := in.Status
	if status == "" {
		status = HandoffPending
	}
	if !status.Valid() {
		return BotHandoff{}, fmt.Errorf("%w: invalid handoff status %q", ErrInvalid, status)
	}
	if err := s.botExists(ctx, s.db, in.FromBotID); err != nil {
		return BotHandoff{}, err
	}
	if err := s.botExists(ctx, s.db, in.ToBotID); err != nil {
		return BotHandoff{}, err
	}

	artifactsJSON, err := encodeJSON(cleanStringSlice(in.ArtifactPaths))
	if err != nil {
		return BotHandoff{}, fmt.Errorf("encode artifact_paths: %w", err)
	}

	id := NewID("hnd")
	now := Now()
	_, err = s.db.ExecContext(ctx, `
INSERT INTO bot_handoffs (
	id, from_bot_id, to_bot_id, title, brief, artifact_paths_json, acceptance_criteria,
	status, request_message_id, response_message_id, result_summary, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?)`,
		id, in.FromBotID, in.ToBotID, title, brief, artifactsJSON,
		strings.TrimSpace(in.AcceptanceCriteria), string(status), nullInt64(in.RequestMessageID), now, now,
	)
	if err != nil {
		return BotHandoff{}, fmt.Errorf("insert handoff: %w", err)
	}
	return s.GetHandoff(ctx, id)
}

func (s *Store) GetHandoff(ctx context.Context, id string) (BotHandoff, error) {
	h, err := scanHandoff(s.db.QueryRowContext(ctx, handoffSelectSQL+` WHERE h.id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return BotHandoff{}, ErrNotFound
	}
	if err != nil {
		return BotHandoff{}, fmt.Errorf("get handoff: %w", err)
	}
	return h, nil
}

func (s *Store) UpdateHandoff(ctx context.Context, id string, in UpdateHandoffInput) (BotHandoff, error) {
	cur, err := s.GetHandoff(ctx, id)
	if err != nil {
		return BotHandoff{}, err
	}
	if in.Status != nil {
		if !in.Status.Valid() {
			return BotHandoff{}, fmt.Errorf("%w: invalid handoff status %q", ErrInvalid, *in.Status)
		}
		cur.Status = *in.Status
	}
	if in.ArtifactPaths != nil {
		cur.ArtifactPaths = cleanStringSlice(*in.ArtifactPaths)
	}
	if in.RequestMessageID != nil {
		v := *in.RequestMessageID
		cur.RequestMessageID = &v
	}
	if in.ResponseMessageID != nil {
		v := *in.ResponseMessageID
		cur.ResponseMessageID = &v
	}
	if in.ResultSummary != nil {
		cur.ResultSummary = strings.TrimSpace(*in.ResultSummary)
	}

	artifactsJSON, err := encodeJSON(cur.ArtifactPaths)
	if err != nil {
		return BotHandoff{}, fmt.Errorf("encode artifact_paths: %w", err)
	}

	_, err = s.db.ExecContext(ctx, `
UPDATE bot_handoffs SET
	status = ?, artifact_paths_json = ?, request_message_id = ?,
	response_message_id = ?, result_summary = ?, updated_at = ?
WHERE id = ?`,
		string(cur.Status), artifactsJSON, nullInt64(cur.RequestMessageID),
		nullInt64(cur.ResponseMessageID), cur.ResultSummary, Now(), id,
	)
	if err != nil {
		return BotHandoff{}, fmt.Errorf("update handoff: %w", err)
	}
	return s.GetHandoff(ctx, id)
}

func (s *Store) ListHandoffsForBot(ctx context.Context, botID string, limit int) ([]BotHandoff, error) {
	if limit <= 0 {
		limit = defaultHandoffsLimit
	}
	rows, err := s.db.QueryContext(ctx,
		handoffSelectSQL+` WHERE h.from_bot_id = ? OR h.to_bot_id = ? ORDER BY h.created_at DESC, h.rowid DESC LIMIT ?`,
		botID, botID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("list handoffs for bot: %w", err)
	}
	defer rows.Close()
	out := make([]BotHandoff, 0)
	for rows.Next() {
		h, err := scanHandoff(rows)
		if err != nil {
			return nil, fmt.Errorf("scan handoff: %w", err)
		}
		out = append(out, h)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate handoffs: %w", err)
	}
	return out, nil
}
