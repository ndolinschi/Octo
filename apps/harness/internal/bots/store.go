package bots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// Store manages persistence in {dataDir}/bots.sqlite.
type Store struct {
	path string
	db   *sql.DB
}

// OpenStore opens or creates {dataDir}/bots.sqlite with mode 0600 and WAL pragmas.
func OpenStore(dataDir string) (*Store, error) {
	absDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("resolve bots data dir: %w", err)
	}
	if err := os.MkdirAll(absDir, privateDir); err != nil {
		return nil, fmt.Errorf("create bots data dir: %w", err)
	}
	makePrivate(absDir)
	dbPath := filepath.Join(absDir, "bots.sqlite")
	db, err := openSQLite(context.Background(), dbPath)
	if err != nil {
		return nil, err
	}
	return &Store{path: dbPath, db: db}, nil
}

func (s *Store) Path() string { return s.path }

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// GetSettings returns the global bots settings row (or defaults if absent).
func (s *Store) GetSettings(ctx context.Context) (BotsSettings, error) {
	var (
		out                         BotsSettings
		enabled, delegationEnabled  int
		defaultUnattendedPolicyText string
	)
	err := s.db.QueryRowContext(ctx, `
SELECT enabled, hub_bot_id, delegation_enabled, max_concurrent, timezone,
       default_unattended_policy, hourly_routine_limit, per_routine_hourly_limit
FROM bots_settings WHERE id = 1`).Scan(
		&enabled, &out.HubBotID, &delegationEnabled, &out.MaxConcurrent, &out.Timezone,
		&defaultUnattendedPolicyText, &out.HourlyRoutineLimit, &out.PerRoutineHourlyLimit,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return DefaultSettings(), nil
	}
	if err != nil {
		return BotsSettings{}, fmt.Errorf("get bots settings: %w", err)
	}
	out.Enabled = intToBool(enabled)
	out.DelegationEnabled = intToBool(delegationEnabled)
	out.DefaultUnattendedPolicy = UnattendedPolicy(defaultUnattendedPolicyText)
	if !out.DefaultUnattendedPolicy.Valid() {
		out.DefaultUnattendedPolicy = UnattendedDraftOnly
	}
	return out, nil
}

// UpdateSettings applies a partial update to bots_settings.
func (s *Store) UpdateSettings(ctx context.Context, in UpdateSettingsInput) (BotsSettings, error) {
	cur, err := s.GetSettings(ctx)
	if err != nil {
		return BotsSettings{}, err
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if in.HubBotID != nil {
		cur.HubBotID = strings.TrimSpace(*in.HubBotID)
	}
	if in.DelegationEnabled != nil {
		cur.DelegationEnabled = *in.DelegationEnabled
	}
	if in.MaxConcurrent != nil {
		if *in.MaxConcurrent < 1 || *in.MaxConcurrent > projectstore.MaxRunningLimit {
			return BotsSettings{}, fmt.Errorf("%w: max_concurrent must be from 1 to %d", ErrInvalid, projectstore.MaxRunningLimit)
		}
		cur.MaxConcurrent = *in.MaxConcurrent
	}
	if in.Timezone != nil {
		tz := strings.TrimSpace(*in.Timezone)
		if tz == "" {
			return BotsSettings{}, fmt.Errorf("%w: timezone must not be empty", ErrInvalid)
		}
		cur.Timezone = tz
	}
	if in.DefaultUnattendedPolicy != nil {
		if !in.DefaultUnattendedPolicy.Valid() {
			return BotsSettings{}, fmt.Errorf("%w: invalid default_unattended_policy %q", ErrInvalid, *in.DefaultUnattendedPolicy)
		}
		cur.DefaultUnattendedPolicy = *in.DefaultUnattendedPolicy
	}
	if in.HourlyRoutineLimit != nil {
		if *in.HourlyRoutineLimit < 1 {
			return BotsSettings{}, fmt.Errorf("%w: hourly_routine_limit must be >= 1", ErrInvalid)
		}
		cur.HourlyRoutineLimit = *in.HourlyRoutineLimit
	}
	if in.PerRoutineHourlyLimit != nil {
		if *in.PerRoutineHourlyLimit < 1 {
			return BotsSettings{}, fmt.Errorf("%w: per_routine_hourly_limit must be >= 1", ErrInvalid)
		}
		cur.PerRoutineHourlyLimit = *in.PerRoutineHourlyLimit
	}

	_, err = s.db.ExecContext(ctx, `
INSERT INTO bots_settings (
	id, enabled, hub_bot_id, delegation_enabled, max_concurrent, timezone,
	default_unattended_policy, hourly_routine_limit, per_routine_hourly_limit, updated_at
) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	enabled = excluded.enabled,
	hub_bot_id = excluded.hub_bot_id,
	delegation_enabled = excluded.delegation_enabled,
	max_concurrent = excluded.max_concurrent,
	timezone = excluded.timezone,
	default_unattended_policy = excluded.default_unattended_policy,
	hourly_routine_limit = excluded.hourly_routine_limit,
	per_routine_hourly_limit = excluded.per_routine_hourly_limit,
	updated_at = excluded.updated_at`,
		boolToInt(cur.Enabled), cur.HubBotID, boolToInt(cur.DelegationEnabled), cur.MaxConcurrent, cur.Timezone,
		string(cur.DefaultUnattendedPolicy), cur.HourlyRoutineLimit, cur.PerRoutineHourlyLimit, Now(),
	)
	if err != nil {
		return BotsSettings{}, fmt.Errorf("update bots settings: %w", err)
	}
	return cur, nil
}

const botSelectSQL = `
SELECT b.id, b.slug, b.name, b.role, b.charter, b.avatar_icon, b.avatar_color,
       b.pinned, b.hidden, b.enabled, b.model, b.access_mode, b.unattended_policy,
       b.session_id, b.linked_projects_json, b.created_at, b.updated_at,
       (SELECT COUNT(*) FROM bot_routines r WHERE r.bot_id = b.id) AS routine_count,
       (SELECT COUNT(*) FROM bot_routines r WHERE r.bot_id = b.id AND r.enabled = 1) AS active_routine_count,
       (SELECT COUNT(*) FROM bot_library_items l WHERE l.bot_id = b.id) AS library_count
FROM bots b`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanBot(sc rowScanner) (Bot, error) {
	var (
		b                                            Bot
		role, icon, color, access, unattended, links string
		pinned, hidden, enabled                      int
	)
	err := sc.Scan(
		&b.ID, &b.Slug, &b.Name, &role, &b.Charter, &icon, &color,
		&pinned, &hidden, &enabled, &b.Model, &access, &unattended,
		&b.SessionID, &links, &b.CreatedAt, &b.UpdatedAt,
		&b.RoutineCount, &b.ActiveRoutineCount, &b.LibraryCount,
	)
	if err != nil {
		return Bot{}, err
	}
	b.Role = BotRole(role)
	b.AvatarIcon = AvatarIcon(icon)
	b.AvatarColor = AvatarColor(color)
	b.Pinned = intToBool(pinned)
	b.Hidden = intToBool(hidden)
	b.Enabled = intToBool(enabled)
	b.AccessMode = AccessMode(access)
	b.UnattendedPolicy = UnattendedPolicy(unattended)
	b.HostProjectID = HostProjectID
	b.State = StateIdle
	b.LinkedProjects = decodeStringSlice(links)
	return b, nil
}

func (s *Store) ListBots(ctx context.Context) ([]Bot, error) {
	rows, err := s.db.QueryContext(ctx, botSelectSQL+` ORDER BY (b.role = 'hub') DESC, b.pinned DESC, b.created_at ASC, b.rowid ASC`)
	if err != nil {
		return nil, fmt.Errorf("list bots: %w", err)
	}
	defer rows.Close()
	out := make([]Bot, 0)
	for rows.Next() {
		b, err := scanBot(rows)
		if err != nil {
			return nil, fmt.Errorf("scan bot: %w", err)
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate bots: %w", err)
	}
	return out, nil
}

func (s *Store) getBotWhere(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, clause string, arg any) (Bot, error) {
	b, err := scanBot(q.QueryRowContext(ctx, botSelectSQL+` WHERE `+clause, arg))
	if errors.Is(err, sql.ErrNoRows) {
		return Bot{}, ErrNotFound
	}
	if err != nil {
		return Bot{}, fmt.Errorf("get bot: %w", err)
	}
	return b, nil
}

func (s *Store) GetBot(ctx context.Context, id string) (Bot, error) {
	return s.getBotWhere(ctx, s.db, `b.id = ?`, id)
}

func (s *Store) GetBotBySlug(ctx context.Context, slug string) (Bot, error) {
	return s.getBotWhere(ctx, s.db, `b.slug = ?`, slug)
}

func (s *Store) GetBotBySession(ctx context.Context, sessionID string) (Bot, error) {
	if strings.TrimSpace(sessionID) == "" {
		return Bot{}, ErrNotFound
	}
	return s.getBotWhere(ctx, s.db, `b.session_id = ?`, sessionID)
}

func (s *Store) CreateBot(ctx context.Context, in CreateBotInput) (Bot, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return Bot{}, fmt.Errorf("%w: bot name is required", ErrInvalid)
	}
	role := in.Role
	if role == "" {
		role = RoleSpoke
	}
	if !role.Valid() {
		return Bot{}, fmt.Errorf("%w: invalid role %q", ErrInvalid, role)
	}
	icon := in.AvatarIcon
	if icon == "" {
		icon = IconBot
	}
	if !icon.Valid() {
		return Bot{}, fmt.Errorf("%w: invalid avatar_icon %q", ErrInvalid, icon)
	}
	color := in.AvatarColor
	if color == "" {
		color = ColorAccent
	}
	if !color.Valid() {
		return Bot{}, fmt.Errorf("%w: invalid avatar_color %q", ErrInvalid, color)
	}
	access := in.AccessMode
	if access == "" {
		access = AccessSupervised
	}
	if !access.Valid() {
		return Bot{}, fmt.Errorf("%w: invalid access_mode %q", ErrInvalid, access)
	}
	unattended := in.UnattendedPolicy
	if unattended == "" {
		unattended = UnattendedDraftOnly
	}
	if !unattended.Valid() {
		return Bot{}, fmt.Errorf("%w: invalid unattended_policy %q", ErrInvalid, unattended)
	}

	pinned := in.Pinned != nil && *in.Pinned
	hidden := in.Hidden != nil && *in.Hidden
	enabled := in.Enabled == nil || *in.Enabled
	linked := cleanStringSlice(in.LinkedProjects)
	linksJSON, err := encodeJSON(linked)
	if err != nil {
		return Bot{}, fmt.Errorf("encode linked_projects: %w", err)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Bot{}, fmt.Errorf("begin create bot tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	slugBase := in.Slug
	if strings.TrimSpace(slugBase) == "" {
		slugBase = name
	}
	slug, err := uniqueSlug(ctx, tx, "bots", slugify(slugBase, "bot"))
	if err != nil {
		return Bot{}, err
	}

	id := NewID("bot")
	now := Now()
	if role == RoleHub {
		if _, err := tx.ExecContext(ctx, `UPDATE bots SET role = 'spoke', updated_at = ? WHERE role = 'hub'`, now); err != nil {
			return Bot{}, fmt.Errorf("demote prior hub: %w", err)
		}
	}

	_, err = tx.ExecContext(ctx, `
INSERT INTO bots (
	id, slug, name, role, charter, avatar_icon, avatar_color,
	pinned, hidden, enabled, model, access_mode, unattended_policy,
	session_id, linked_projects_json, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, slug, name, string(role), strings.TrimSpace(in.Charter), string(icon), string(color),
		boolToInt(pinned), boolToInt(hidden), boolToInt(enabled), strings.TrimSpace(in.Model),
		string(access), string(unattended), strings.TrimSpace(in.SessionID), linksJSON, now, now,
	)
	if err != nil {
		return Bot{}, fmt.Errorf("insert bot: %w", err)
	}

	if role == RoleHub {
		if _, err := tx.ExecContext(ctx, `UPDATE bots_settings SET hub_bot_id = ?, updated_at = ? WHERE id = 1`, id, now); err != nil {
			return Bot{}, fmt.Errorf("update hub_bot_id: %w", err)
		}
	}

	bot, err := s.getBotWhere(ctx, tx, `b.id = ?`, id)
	if err != nil {
		return Bot{}, err
	}
	if err := tx.Commit(); err != nil {
		return Bot{}, fmt.Errorf("commit create bot: %w", err)
	}
	return bot, nil
}

func (s *Store) UpdateBot(ctx context.Context, id string, in UpdateBotInput) (Bot, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Bot{}, fmt.Errorf("begin update bot tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := s.getBotWhere(ctx, tx, `b.id = ?`, id)
	if err != nil {
		return Bot{}, err
	}
	prevRole := cur.Role

	if in.Name != nil {
		name := strings.TrimSpace(*in.Name)
		if name == "" {
			return Bot{}, fmt.Errorf("%w: bot name must not be empty", ErrInvalid)
		}
		cur.Name = name
	}
	if in.Role != nil {
		if !in.Role.Valid() {
			return Bot{}, fmt.Errorf("%w: invalid role %q", ErrInvalid, *in.Role)
		}
		cur.Role = *in.Role
	}
	if in.Charter != nil {
		cur.Charter = strings.TrimSpace(*in.Charter)
	}
	if in.AvatarIcon != nil {
		if !in.AvatarIcon.Valid() {
			return Bot{}, fmt.Errorf("%w: invalid avatar_icon %q", ErrInvalid, *in.AvatarIcon)
		}
		cur.AvatarIcon = *in.AvatarIcon
	}
	if in.AvatarColor != nil {
		if !in.AvatarColor.Valid() {
			return Bot{}, fmt.Errorf("%w: invalid avatar_color %q", ErrInvalid, *in.AvatarColor)
		}
		cur.AvatarColor = *in.AvatarColor
	}
	if in.Pinned != nil {
		cur.Pinned = *in.Pinned
	}
	if in.Hidden != nil {
		cur.Hidden = *in.Hidden
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if in.Model != nil {
		cur.Model = strings.TrimSpace(*in.Model)
	}
	if in.AccessMode != nil {
		if !in.AccessMode.Valid() {
			return Bot{}, fmt.Errorf("%w: invalid access_mode %q", ErrInvalid, *in.AccessMode)
		}
		cur.AccessMode = *in.AccessMode
	}
	if in.UnattendedPolicy != nil {
		if !in.UnattendedPolicy.Valid() {
			return Bot{}, fmt.Errorf("%w: invalid unattended_policy %q", ErrInvalid, *in.UnattendedPolicy)
		}
		cur.UnattendedPolicy = *in.UnattendedPolicy
	}
	if in.SessionID != nil {
		cur.SessionID = strings.TrimSpace(*in.SessionID)
	}
	if in.LinkedProjects != nil {
		cur.LinkedProjects = cleanStringSlice(*in.LinkedProjects)
	}

	linksJSON, err := encodeJSON(cur.LinkedProjects)
	if err != nil {
		return Bot{}, fmt.Errorf("encode linked_projects: %w", err)
	}

	now := Now()
	if cur.Role == RoleHub {
		if _, err := tx.ExecContext(ctx, `UPDATE bots SET role = 'spoke', updated_at = ? WHERE role = 'hub' AND id != ?`, now, id); err != nil {
			return Bot{}, fmt.Errorf("demote prior hub: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE bots_settings SET hub_bot_id = ?, updated_at = ? WHERE id = 1`, id, now); err != nil {
			return Bot{}, fmt.Errorf("update hub_bot_id: %w", err)
		}
	} else if prevRole == RoleHub {
		if _, err := tx.ExecContext(ctx, `UPDATE bots_settings SET hub_bot_id = '', updated_at = ? WHERE id = 1 AND hub_bot_id = ?`, now, id); err != nil {
			return Bot{}, fmt.Errorf("clear hub_bot_id: %w", err)
		}
	}

	_, err = tx.ExecContext(ctx, `
UPDATE bots SET
	name = ?, role = ?, charter = ?, avatar_icon = ?, avatar_color = ?,
	pinned = ?, hidden = ?, enabled = ?, model = ?, access_mode = ?,
	unattended_policy = ?, session_id = ?, linked_projects_json = ?, updated_at = ?
WHERE id = ?`,
		cur.Name, string(cur.Role), cur.Charter, string(cur.AvatarIcon), string(cur.AvatarColor),
		boolToInt(cur.Pinned), boolToInt(cur.Hidden), boolToInt(cur.Enabled), cur.Model,
		string(cur.AccessMode), string(cur.UnattendedPolicy), cur.SessionID, linksJSON, now, id,
	)
	if err != nil {
		return Bot{}, fmt.Errorf("update bot: %w", err)
	}

	updated, err := s.getBotWhere(ctx, tx, `b.id = ?`, id)
	if err != nil {
		return Bot{}, err
	}
	if err := tx.Commit(); err != nil {
		return Bot{}, fmt.Errorf("commit update bot: %w", err)
	}
	return updated, nil
}

func (s *Store) DeleteBot(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin delete bot tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.ExecContext(ctx, `DELETE FROM bots WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("delete bot: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("delete bot rows affected: %w", err)
	}
	if n == 0 {
		return ErrNotFound
	}
	if _, err := tx.ExecContext(ctx, `UPDATE bots_settings SET hub_bot_id = '', updated_at = ? WHERE id = 1 AND hub_bot_id = ?`, Now(), id); err != nil {
		return fmt.Errorf("clear hub_bot_id on delete: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit delete bot: %w", err)
	}
	return nil
}

func (s *Store) botExists(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id string) error {
	var found string
	err := q.QueryRowContext(ctx, `SELECT id FROM bots WHERE id = ?`, id).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("check bot exists: %w", err)
	}
	return nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func intToBool(v int) bool { return v != 0 }

func slugify(raw, fallback string) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if b.Len() > 0 && !prevDash {
			b.WriteByte('-')
			prevDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if len(out) > 48 {
		out = strings.TrimRight(out[:48], "-")
	}
	if out == "" {
		return fallback
	}
	return out
}

func uniqueSlug(ctx context.Context, tx *sql.Tx, table, base string) (string, error) {
	var query string
	switch table {
	case "bots":
		query = `SELECT 1 FROM bots WHERE slug = ?`
	case "bot_skills":
		query = `SELECT 1 FROM bot_skills WHERE slug = ?`
	default:
		return "", fmt.Errorf("%w: unsupported slug table %q", ErrInvalid, table)
	}
	candidate := base
	for i := 1; i <= 1000; i++ {
		if i > 1 {
			candidate = fmt.Sprintf("%s-%d", base, i)
		}
		var exists int
		err := tx.QueryRowContext(ctx, query, candidate).Scan(&exists)
		if errors.Is(err, sql.ErrNoRows) {
			return candidate, nil
		}
		if err != nil {
			return "", fmt.Errorf("check slug uniqueness: %w", err)
		}
	}
	return fmt.Sprintf("%s-%s", base, NewID("s")[2:8]), nil
}

func cleanStringSlice(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func encodeJSON(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func decodeStringSlice(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func decodeStringMap(raw string) map[string]string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out map[string]string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || len(out) == 0 {
		return nil
	}
	return out
}

func nullInt64(v *int64) sql.NullInt64 {
	if v == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *v, Valid: true}
}

func ptrInt64(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}
