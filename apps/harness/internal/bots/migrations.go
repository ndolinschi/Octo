package bots

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	_ "modernc.org/sqlite"
)

const (
	privateDir  = 0o700
	privateFile = 0o600
)

// SchemaVersion is the PRAGMA user_version written and understood by this binary.
// 1 is the first release; 2 rebuilds idx_bot_routines_bot and idx_bot_routines_enabled
// with their wider column lists (CREATE INDEX IF NOT EXISTS keeps a pre-existing definition).
const SchemaVersion = 2

// NewerSchemaError reports that bots.sqlite was written by a newer version of Octo.
type NewerSchemaError struct {
	Path    string
	Version int
}

func (e *NewerSchemaError) Error() string {
	return fmt.Sprintf("%s was written by a newer version of the app (database schema %d, this version understands up to %d): "+
		"update the app; the database was left untouched", e.Path, e.Version, SchemaVersion)
}

const botsSchema = `
CREATE TABLE IF NOT EXISTS bots (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL UNIQUE,
	name TEXT NOT NULL,
	role TEXT NOT NULL DEFAULT 'spoke',
	charter TEXT NOT NULL DEFAULT '',
	avatar_icon TEXT NOT NULL DEFAULT 'bot',
	avatar_color TEXT NOT NULL DEFAULT 'accent',
	pinned INTEGER NOT NULL DEFAULT 0,
	hidden INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1,
	model TEXT NOT NULL DEFAULT '',
	access_mode TEXT NOT NULL DEFAULT 'supervised',
	unattended_policy TEXT NOT NULL DEFAULT 'draft_only',
	session_id TEXT NOT NULL DEFAULT '',
	linked_projects_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bots_session ON bots(session_id);
CREATE INDEX IF NOT EXISTS idx_bots_role ON bots(role);

CREATE TABLE IF NOT EXISTS bots_settings (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	enabled INTEGER NOT NULL DEFAULT 1,
	hub_bot_id TEXT NOT NULL DEFAULT '',
	delegation_enabled INTEGER NOT NULL DEFAULT 1,
	max_concurrent INTEGER NOT NULL DEFAULT 4,
	timezone TEXT NOT NULL DEFAULT 'UTC',
	default_unattended_policy TEXT NOT NULL DEFAULT 'draft_only',
	hourly_routine_limit INTEGER NOT NULL DEFAULT 200,
	per_routine_hourly_limit INTEGER NOT NULL DEFAULT 60,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_skills (
	id TEXT PRIMARY KEY,
	slug TEXT NOT NULL UNIQUE,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	scope TEXT NOT NULL DEFAULT 'all',
	instructions_md TEXT NOT NULL DEFAULT '',
	requires_approval INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_routines (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	instruction TEXT NOT NULL,
	skill_id TEXT NOT NULL DEFAULT '',
	trigger_kind TEXT NOT NULL DEFAULT 'cron',
	cron_expr TEXT NOT NULL DEFAULT '',
	timezone TEXT NOT NULL DEFAULT 'UTC',
	schedule_summary TEXT NOT NULL DEFAULT '',
	webhook_secret_sha TEXT NOT NULL DEFAULT '',
	event_filter_json TEXT NOT NULL DEFAULT '{}',
	notify_on TEXT NOT NULL DEFAULT 'changes_only',
	enabled INTEGER NOT NULL DEFAULT 1,
	last_run_at TEXT NOT NULL DEFAULT '',
	next_run_at TEXT NOT NULL DEFAULT '',
	last_status TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_routines_bot ON bot_routines(bot_id, enabled, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_routines_enabled ON bot_routines(enabled, trigger_kind, next_run_at);

CREATE TABLE IF NOT EXISTS bot_routine_runs (
	id TEXT PRIMARY KEY,
	routine_id TEXT NOT NULL REFERENCES bot_routines(id) ON DELETE CASCADE,
	bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
	trigger_source TEXT NOT NULL,
	status TEXT NOT NULL,
	turn_message_id INTEGER,
	payload_preview TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL DEFAULT '',
	error TEXT NOT NULL DEFAULT '',
	started_at TEXT NOT NULL,
	finished_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_routine ON bot_routine_runs(routine_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_started ON bot_routine_runs(started_at);
CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_bot ON bot_routine_runs(bot_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_countable_started ON bot_routine_runs(started_at) WHERE status != 'skipped_rate_limit';
CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_countable_routine ON bot_routine_runs(routine_id, started_at) WHERE status != 'skipped_rate_limit';

CREATE TABLE IF NOT EXISTS bot_handoffs (
	id TEXT PRIMARY KEY,
	from_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
	to_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
	title TEXT NOT NULL,
	brief TEXT NOT NULL,
	artifact_paths_json TEXT NOT NULL DEFAULT '[]',
	acceptance_criteria TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'pending',
	request_message_id INTEGER,
	response_message_id INTEGER,
	result_summary TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_handoffs_from ON bot_handoffs(from_bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_handoffs_to ON bot_handoffs(to_bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bot_library_items (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	title TEXT NOT NULL,
	path_or_url TEXT NOT NULL,
	mime_type TEXT NOT NULL DEFAULT '',
	size_bytes INTEGER NOT NULL DEFAULT 0,
	message_id INTEGER,
	pinned INTEGER NOT NULL DEFAULT 0,
	preview_url TEXT NOT NULL DEFAULT '',
	preview_text TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_library_bot ON bot_library_items(bot_id, pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_library_bot_kind ON bot_library_items(bot_id, kind, pinned DESC, created_at DESC);
`

func openSQLite(ctx context.Context, path string) (*sql.DB, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve sqlite path: %w", err)
	}
	if _, statErr := os.Stat(abs); os.IsNotExist(statErr) {
		f, createErr := os.OpenFile(abs, os.O_RDWR|os.O_CREATE|os.O_EXCL, privateFile)
		if createErr != nil && !os.IsExist(createErr) {
			return nil, fmt.Errorf("create sqlite file: %w", createErr)
		}
		if f != nil {
			_ = f.Close()
		}
	}
	uriPath := filepath.ToSlash(abs)
	if !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{
		Scheme:   "file",
		Path:     uriPath,
		RawQuery: "_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)",
	}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}
	// Check schema version before switching journal_mode so a newer DB is never mutated.
	if err := checkVersion(ctx, db, abs); err != nil {
		_ = db.Close()
		return nil, err
	}
	for _, pragma := range []string{
		`PRAGMA journal_mode = WAL`,
		`PRAGMA synchronous = NORMAL`,
		`PRAGMA busy_timeout = 5000`,
		`PRAGMA foreign_keys = ON`,
		`PRAGMA cache_size = -8000`,
		`PRAGMA temp_store = MEMORY`,
		`PRAGMA journal_size_limit = 67108864`,
	} {
		if _, err := db.ExecContext(ctx, pragma); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("set sqlite pragma %q: %w", pragma, err)
		}
	}
	if err := migrate(ctx, db, abs); err != nil {
		_ = db.Close()
		return nil, err
	}
	makeSQLitePrivate(abs)
	return db, nil
}

func checkVersion(ctx context.Context, db *sql.DB, path string) error {
	var v int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&v); err != nil {
		return fmt.Errorf("read bots schema version: %w", err)
	}
	if v > SchemaVersion {
		return &NewerSchemaError{Path: path, Version: v}
	}
	return nil
}

func migrate(ctx context.Context, db *sql.DB, path string) error {
	var v int
	if err := db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&v); err != nil {
		return fmt.Errorf("read bots schema version: %w", err)
	}
	if v > SchemaVersion {
		return &NewerSchemaError{Path: path, Version: v}
	}
	if v == SchemaVersion {
		return nil
	}
	if _, err := db.ExecContext(ctx, botsSchema); err != nil {
		return fmt.Errorf("apply bots schema: %w", err)
	}
	def := DefaultSettings()
	_, err := db.ExecContext(ctx, `
INSERT OR IGNORE INTO bots_settings (
	id, enabled, hub_bot_id, delegation_enabled, max_concurrent,
	timezone, default_unattended_policy, hourly_routine_limit, per_routine_hourly_limit, updated_at
) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		boolToInt(def.Enabled), def.HubBotID, boolToInt(def.DelegationEnabled), def.MaxConcurrent,
		def.Timezone, string(def.DefaultUnattendedPolicy), def.HourlyRoutineLimit, def.PerRoutineHourlyLimit, Now(),
	)
	if err != nil {
		return fmt.Errorf("seed bots settings: %w", err)
	}
	if err := migrateV2RoutineIndexes(ctx, db, v); err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, fmt.Sprintf(`PRAGMA user_version = %d`, SchemaVersion)); err != nil {
		return fmt.Errorf("stamp bots schema version: %w", err)
	}
	return nil
}

// migrateV2RoutineIndexes drops and recreates the two routine indexes whose column
// lists changed: CREATE INDEX IF NOT EXISTS is a no-op when the name already exists,
// so a schema-1 database would keep (bot_id, created_at) and (enabled, trigger_kind).
func migrateV2RoutineIndexes(ctx context.Context, db *sql.DB, from int) error {
	if from >= 2 {
		return nil
	}
	for _, q := range []string{
		`DROP INDEX IF EXISTS idx_bot_routines_bot`,
		`DROP INDEX IF EXISTS idx_bot_routines_enabled`,
		`CREATE INDEX IF NOT EXISTS idx_bot_routines_bot ON bot_routines(bot_id, enabled, created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_bot_routines_enabled ON bot_routines(enabled, trigger_kind, next_run_at)`,
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("schema 2 routine indexes: %w", err)
		}
	}
	return nil
}

func makePrivate(path string) {
	if runtime.GOOS == "windows" {
		return
	}
	fi, err := os.Lstat(path)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 {
		return
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		if err := os.Chmod(path, perm&^0o077); err != nil {
			slog.Warn("could not make bots data file private", "path", path, "err", err)
		}
	}
}

func makeSQLitePrivate(path string) {
	for _, p := range []string{path, path + "-wal", path + "-shm", path + "-journal"} {
		makePrivate(p)
	}
}
