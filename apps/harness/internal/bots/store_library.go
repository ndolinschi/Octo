package bots

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

const librarySelectSQL = `
SELECT id, bot_id, kind, title, path_or_url, mime_type, size_bytes,
       message_id, pinned, preview_url, preview_text, created_at
FROM bot_library_items`

func scanLibraryItem(sc rowScanner) (BotLibraryItem, error) {
	var (
		item   BotLibraryItem
		kind   string
		msgID  sql.NullInt64
		pinned int
	)
	err := sc.Scan(
		&item.ID, &item.BotID, &kind, &item.Title, &item.PathOrURL, &item.MimeType, &item.SizeBytes,
		&msgID, &pinned, &item.PreviewURL, &item.PreviewText, &item.CreatedAt,
	)
	if err != nil {
		return BotLibraryItem{}, err
	}
	item.Kind = LibraryKind(kind)
	item.MessageID = ptrInt64(msgID)
	item.Pinned = intToBool(pinned)
	return item, nil
}

func (s *Store) CreateLibraryItem(ctx context.Context, botID string, in CreateLibraryItemInput) (BotLibraryItem, error) {
	if err := s.botExists(ctx, s.db, botID); err != nil {
		return BotLibraryItem{}, err
	}
	if !in.Kind.Valid() {
		return BotLibraryItem{}, fmt.Errorf("%w: invalid library kind %q", ErrInvalid, in.Kind)
	}
	title := strings.TrimSpace(in.Title)
	pathOrURL := strings.TrimSpace(in.PathOrURL)
	if title == "" || pathOrURL == "" {
		return BotLibraryItem{}, fmt.Errorf("%w: title and path_or_url are required", ErrInvalid)
	}
	if in.SizeBytes < 0 {
		return BotLibraryItem{}, fmt.Errorf("%w: size_bytes must be >= 0", ErrInvalid)
	}

	id := NewID("lib")
	_, err := s.db.ExecContext(ctx, `
INSERT INTO bot_library_items (
	id, bot_id, kind, title, path_or_url, mime_type, size_bytes,
	message_id, pinned, preview_url, preview_text, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, botID, string(in.Kind), title, pathOrURL, strings.TrimSpace(in.MimeType), in.SizeBytes,
		nullInt64(in.MessageID), boolToInt(in.Pinned), in.PreviewURL, in.PreviewText, Now(),
	)
	if err != nil {
		return BotLibraryItem{}, fmt.Errorf("insert library item: %w", err)
	}
	return s.GetLibraryItem(ctx, id)
}

func (s *Store) GetLibraryItem(ctx context.Context, id string) (BotLibraryItem, error) {
	item, err := scanLibraryItem(s.db.QueryRowContext(ctx, librarySelectSQL+` WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return BotLibraryItem{}, ErrNotFound
	}
	if err != nil {
		return BotLibraryItem{}, fmt.Errorf("get library item: %w", err)
	}
	return item, nil
}

func (s *Store) UpdateLibraryItem(ctx context.Context, id string, in UpdateLibraryItemInput) (BotLibraryItem, error) {
	cur, err := s.GetLibraryItem(ctx, id)
	if err != nil {
		return BotLibraryItem{}, err
	}
	if in.Pinned != nil {
		cur.Pinned = *in.Pinned
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" {
			return BotLibraryItem{}, fmt.Errorf("%w: title must not be empty", ErrInvalid)
		}
		cur.Title = title
	}
	_, err = s.db.ExecContext(ctx, `UPDATE bot_library_items SET pinned = ?, title = ? WHERE id = ?`,
		boolToInt(cur.Pinned), cur.Title, id,
	)
	if err != nil {
		return BotLibraryItem{}, fmt.Errorf("update library item: %w", err)
	}
	return cur, nil
}

func (s *Store) DeleteLibraryItem(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM bot_library_items WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("delete library item: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("delete library item rows affected: %w", err)
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) ListLibraryItems(ctx context.Context, botID string, filter LibraryFilter) ([]BotLibraryItem, error) {
	var (
		clauses = []string{`bot_id = ?`}
		args    = []any{botID}
	)
	if filter.Kind != "" {
		if !filter.Kind.Valid() {
			return nil, fmt.Errorf("%w: invalid library kind %q", ErrInvalid, filter.Kind)
		}
		clauses = append(clauses, `kind = ?`)
		args = append(args, string(filter.Kind))
	}
	if filter.Pinned != nil {
		clauses = append(clauses, `pinned = ?`)
		args = append(args, boolToInt(*filter.Pinned))
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		pattern := "%" + escapeLike(strings.ToLower(q)) + "%"
		clauses = append(clauses, `(LOWER(title) LIKE ? ESCAPE '\' OR LOWER(path_or_url) LIKE ? ESCAPE '\')`)
		args = append(args, pattern, pattern)
	}

	const (
		defaultLibraryLimit = 100
		maxLibraryLimit     = 500
	)
	limit := filter.Limit
	if limit <= 0 {
		limit = defaultLibraryLimit
	} else if limit > maxLibraryLimit {
		limit = maxLibraryLimit
	}
	query := librarySelectSQL + ` WHERE ` + strings.Join(clauses, ` AND `) + ` ORDER BY pinned DESC, created_at DESC, rowid DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list library items: %w", err)
	}
	defer rows.Close()
	out := make([]BotLibraryItem, 0)
	for rows.Next() {
		item, err := scanLibraryItem(rows)
		if err != nil {
			return nil, fmt.Errorf("scan library item: %w", err)
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate library items: %w", err)
	}
	return out, nil
}

const skillSelectSQL = `
SELECT id, slug, name, description, scope, instructions_md, requires_approval, created_at, updated_at
FROM bot_skills`

func scanSkill(sc rowScanner) (BotSkill, error) {
	var (
		sk               BotSkill
		requiresApproval int
	)
	err := sc.Scan(
		&sk.ID, &sk.Slug, &sk.Name, &sk.Description, &sk.Scope,
		&sk.InstructionsMD, &requiresApproval, &sk.CreatedAt, &sk.UpdatedAt,
	)
	if err != nil {
		return BotSkill{}, err
	}
	sk.RequiresApproval = intToBool(requiresApproval)
	return sk, nil
}

func (s *Store) ListSkills(ctx context.Context) ([]BotSkill, error) {
	rows, err := s.db.QueryContext(ctx, skillSelectSQL+` ORDER BY LOWER(name) ASC, created_at ASC`)
	if err != nil {
		return nil, fmt.Errorf("list skills: %w", err)
	}
	defer rows.Close()
	out := make([]BotSkill, 0)
	for rows.Next() {
		sk, err := scanSkill(rows)
		if err != nil {
			return nil, fmt.Errorf("scan skill: %w", err)
		}
		out = append(out, sk)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate skills: %w", err)
	}
	return out, nil
}

func (s *Store) GetSkill(ctx context.Context, id string) (BotSkill, error) {
	sk, err := scanSkill(s.db.QueryRowContext(ctx, skillSelectSQL+` WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return BotSkill{}, ErrNotFound
	}
	if err != nil {
		return BotSkill{}, fmt.Errorf("get skill: %w", err)
	}
	return sk, nil
}

func (s *Store) CreateSkill(ctx context.Context, in CreateSkillInput) (BotSkill, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return BotSkill{}, fmt.Errorf("%w: skill name is required", ErrInvalid)
	}
	scope := strings.TrimSpace(in.Scope)
	if scope == "" {
		scope = "all"
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return BotSkill{}, fmt.Errorf("begin create skill tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	slugBase := in.Slug
	if strings.TrimSpace(slugBase) == "" {
		slugBase = name
	}
	slug, err := uniqueSlug(ctx, tx, "bot_skills", slugify(slugBase, "skill"))
	if err != nil {
		return BotSkill{}, err
	}

	id := NewID("skl")
	now := Now()
	_, err = tx.ExecContext(ctx, `
INSERT INTO bot_skills (
	id, slug, name, description, scope, instructions_md, requires_approval, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, slug, name, strings.TrimSpace(in.Description), scope,
		in.InstructionsMD, boolToInt(in.RequiresApproval), now, now,
	)
	if err != nil {
		return BotSkill{}, fmt.Errorf("insert skill: %w", err)
	}
	sk, err := scanSkill(tx.QueryRowContext(ctx, skillSelectSQL+` WHERE id = ?`, id))
	if err != nil {
		return BotSkill{}, fmt.Errorf("reload skill: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return BotSkill{}, fmt.Errorf("commit create skill: %w", err)
	}
	return sk, nil
}

func (s *Store) UpdateSkill(ctx context.Context, id string, in UpdateSkillInput) (BotSkill, error) {
	cur, err := s.GetSkill(ctx, id)
	if err != nil {
		return BotSkill{}, err
	}
	if in.Name != nil {
		name := strings.TrimSpace(*in.Name)
		if name == "" {
			return BotSkill{}, fmt.Errorf("%w: skill name must not be empty", ErrInvalid)
		}
		cur.Name = name
	}
	if in.Description != nil {
		cur.Description = strings.TrimSpace(*in.Description)
	}
	if in.Scope != nil {
		scope := strings.TrimSpace(*in.Scope)
		if scope == "" {
			scope = "all"
		}
		cur.Scope = scope
	}
	if in.InstructionsMD != nil {
		cur.InstructionsMD = *in.InstructionsMD
	}
	if in.RequiresApproval != nil {
		cur.RequiresApproval = *in.RequiresApproval
	}

	now := Now()
	_, err = s.db.ExecContext(ctx, `
UPDATE bot_skills SET
	name = ?, description = ?, scope = ?, instructions_md = ?, requires_approval = ?, updated_at = ?
WHERE id = ?`,
		cur.Name, cur.Description, cur.Scope, cur.InstructionsMD, boolToInt(cur.RequiresApproval), now, id,
	)
	if err != nil {
		return BotSkill{}, fmt.Errorf("update skill: %w", err)
	}
	cur.UpdatedAt = now
	return cur, nil
}

func (s *Store) DeleteSkill(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM bot_skills WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("delete skill: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("delete skill rows affected: %w", err)
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}
