package projectstore

import (
	"context"
	"database/sql"
	"sync/atomic"
	"time"
)

const projectSchema = `
CREATE TABLE IF NOT EXISTS project (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	instructions TEXT NOT NULL,
	models_json TEXT NOT NULL,
	max_depth INTEGER NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	budget_usd REAL,
	access TEXT NOT NULL DEFAULT 'full',
	queue_paused INTEGER NOT NULL DEFAULT 0,
	memory_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS folders (
	id TEXT PRIMARY KEY,
	label TEXT NOT NULL UNIQUE,
	path TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
	id TEXT PRIMARY KEY,
	parent_id TEXT,
	depth INTEGER NOT NULL,
	role TEXT NOT NULL,
	title TEXT NOT NULL,
	task TEXT NOT NULL,
	model TEXT NOT NULL,
	tier TEXT,
	status TEXT NOT NULL,
	result TEXT,
	error TEXT,
	spawn_tool_use_id TEXT,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	started_at TEXT,
	finished_at TEXT,
	context_used INTEGER,
	context_size INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	agent_id TEXT NOT NULL,
	role TEXT NOT NULL,
	content_json TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_agent ON messages (agent_id, id);
CREATE TABLE IF NOT EXISTS notes (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	content TEXT NOT NULL,
	author TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
	id INTEGER PRIMARY KEY,
	agent_id TEXT NOT NULL,
	model TEXT NOT NULL,
	source TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cache_read_tokens INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0,
	cost_usd REAL,
	created_at TEXT NOT NULL,
	served_model TEXT,
	tier TEXT,
	route_trigger TEXT,
	router_request_id TEXT,
	cost_estimated INTEGER NOT NULL DEFAULT 0,
	role TEXT,
	flat_rate INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_created ON usage (created_at);
CREATE INDEX IF NOT EXISTS usage_agent ON usage (agent_id, id);
CREATE TABLE IF NOT EXISTS compactions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	agent_id TEXT NOT NULL,
	summary TEXT NOT NULL,
	upto_message_id INTEGER NOT NULL,
	created_at TEXT NOT NULL,
	usage_id INTEGER
);
CREATE INDEX IF NOT EXISTS compactions_agent ON compactions (agent_id, id);
CREATE TABLE IF NOT EXISTS acp_sessions (
	agent_id TEXT PRIMARY KEY,
	plugin_agent TEXT NOT NULL,
	model TEXT NOT NULL,
	session_id TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS side_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	side_id TEXT NOT NULL,
	role TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS blobs (
	hash TEXT PRIMARY KEY,
	content BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS changes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	turn_id INTEGER NOT NULL,
	agent_id TEXT NOT NULL,
	folder TEXT NOT NULL,
	path TEXT NOT NULL,
	before_hash TEXT,
	after_hash TEXT,
	added INTEGER,
	removed INTEGER,
	created_at TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'modified',
	note TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL DEFAULT '',
	tool_use_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS changes_turn ON changes (turn_id, id);
CREATE TABLE IF NOT EXISTS tasks (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	status TEXT NOT NULL,
	goal TEXT NOT NULL DEFAULT '',
	goal_by TEXT NOT NULL DEFAULT 'harness',
	auto INTEGER NOT NULL DEFAULT 1,
	data_json TEXT NOT NULL DEFAULT '{}',
	outcome TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_files (
	path TEXT PRIMARY KEY,
	summary TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_docs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL,
	ref TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	date TEXT NOT NULL,
	superseded INTEGER NOT NULL DEFAULT 0,
	message_id INTEGER NOT NULL DEFAULT 0,
	task_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS search_docs_ref ON search_docs (kind, ref);
CREATE VIRTUAL TABLE IF NOT EXISTS search_u USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS search_t USING fts5(title, body, tokenize = 'trigram');
-- Schema 5: the same documents as stems (Russian Snowball, ё folded to е), searched with stemmed queries.
CREATE VIRTUAL TABLE IF NOT EXISTS search_s USING fts5(title, body, tokenize = 'unicode61');
CREATE TABLE IF NOT EXISTS context_receipts (
	turn_id INTEGER PRIMARY KEY,
	mode TEXT NOT NULL,
	receipt_json TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS queue (
	id TEXT PRIMARY KEY,
	seq INTEGER NOT NULL,
	text TEXT NOT NULL,
	created_at TEXT NOT NULL
);`

// DB is one project's database. All methods are safe for concurrent use.
type DB struct {
	id   string
	sql  *sql.DB // serialized writer connection (MaxOpenConns=1)
	read *sql.DB // concurrent query-only reader pool (nil falls back to sql)
	// dir is the project's data directory (project.sqlite and its files).
	dir string
	// redact, when set, scrubs secret values from text before it is indexed.
	redact   atomic.Pointer[func(string) string]
	lastUsed atomic.Int64
}

func (d *DB) ro() *sql.DB {
	if d.read != nil {
		return d.read
	}
	return d.sql
}

func (d *DB) touchUsed() {
	d.lastUsed.Store(time.Now().UnixNano())
}

func (d *DB) close() error {
	var first error
	if d.read != nil && d.read != d.sql {
		if err := d.read.Close(); err != nil {
			first = err
		}
	}
	if d.sql != nil {
		if err := d.sql.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// SetRedactor sets the function that removes secret values from text before it
// is written to the search index.
func (d *DB) SetRedactor(f func(string) string) { d.redact.Store(&f) }

func (d *DB) scrub(s string) string {
	if f := d.redact.Load(); f != nil && *f != nil {
		return (*f)(s)
	}
	return s
}

// Dir is the project's data directory.
func (d *DB) Dir() string { return d.dir }

func (d *DB) ID() string { return d.id }

func (d *DB) init(ctx context.Context, in NewProject) error {
	now := Now()
	_, err := d.sql.ExecContext(ctx,
		`INSERT INTO project (id, name, description, instructions, models_json, max_depth, created_at, updated_at, budget_usd, access, memory_json, network, network_private, mode)
		 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		in.Name, in.Description, in.Instructions, in.ModelsJSON, in.MaxDepth, now, now, in.BudgetUSD, orSupervised(in.Access), orEmptyJSON(in.MemoryJSON),
		orNetworkOff(in.Network), in.NetworkPrivate, orAgentMode(in.Mode))
	if err != nil {
		return err
	}
	if err := d.ReplaceFolders(ctx, in.Folders); err != nil {
		return err
	}
	if _, err = d.CreateAgent(ctx, NewAgent{Role: OrchestratorRole, Model: in.OrchestratorModel, Status: StatusIdle}); err != nil {
		return err
	}
	// The default session exists from the start and the orchestrator row is its root (schema 15).
	_, err = d.RootAgent(ctx, "")
	return err
}

func (d *DB) Info(ctx context.Context) (Project, error) {
	p := Project{ID: d.id}
	var budget sql.NullFloat64
	err := d.ro().QueryRowContext(ctx,
		`SELECT name, description, instructions, models_json, max_depth, created_at, updated_at, budget_usd, access, memory_json, network, network_private, mode FROM project WHERE id = 1`,
	).Scan(&p.Name, &p.Description, &p.Instructions, &p.ModelsJSON, &p.MaxDepth, &p.CreatedAt, &p.UpdatedAt, &budget, &p.Access, &p.MemoryJSON, &p.Network, &p.NetworkPrivate, &p.Mode)
	if err == sql.ErrNoRows {
		return p, ErrNotFound
	}
	if budget.Valid {
		p.BudgetUSD = &budget.Float64
	}
	return p, err
}

func (d *DB) UpdateInfo(ctx context.Context, patch InfoPatch) error {
	set := newSetter()
	set.str("name", patch.Name)
	set.str("description", patch.Description)
	set.str("instructions", patch.Instructions)
	set.str("models_json", patch.ModelsJSON)
	if patch.MaxDepth != nil {
		set.add("max_depth", *patch.MaxDepth)
	}
	if patch.SetBudget {
		var v any
		if patch.BudgetUSD != nil {
			v = *patch.BudgetUSD
		}
		set.add("budget_usd", v)
	}
	set.str("access", patch.Access)
	set.str("memory_json", patch.MemoryJSON)
	set.str("network", patch.Network)
	set.str("mode", patch.Mode)
	if patch.NetworkPrivate != nil {
		set.add("network_private", *patch.NetworkPrivate)
	}
	set.add("updated_at", Now())
	return set.exec(ctx, d.sql, "project", "id = 1")
}

// SummarySnapshot holds the lightweight project, root-agent, and optional session summary fields needed by Service.List.
type SummarySnapshot struct {
	Name           string
	Description    string
	CreatedAt      string
	UpdatedAt      string
	AgentCount     int
	RootRunning    bool
	RootFailed     bool
	SessionsTotal  int
	SessionsQueued int
	SessionsFailed int
}

// SummarySnapshot reads the project summary fields, total agent count, root
// running/failed status flags, and (when withSessions is true) idle main-session
// counts in a single query without reading instructions, models_json,
// memory_json, or running usage subqueries.
func (d *DB) SummarySnapshot(ctx context.Context, withSessions bool) (SummarySnapshot, error) {
	var s SummarySnapshot
	if withSessions {
		err := d.ro().QueryRowContext(ctx, `SELECT p.name, p.description, p.created_at, p.updated_at,
			ag.cnt, ag.running, ag.failed,
			ss.total, ss.queued, ss.failed
			FROM project p
			CROSS JOIN (
				SELECT COUNT(*) AS cnt,
					COALESCE(MAX(CASE WHEN parent_id IS NULL AND status = 'running' THEN 1 ELSE 0 END), 0) AS running,
					COALESCE(MAX(CASE WHEN parent_id IS NULL AND (status = 'failed' OR (error IS NOT NULL AND error != '' AND substr(error, 1, 8) != 'warning:')) THEN 1 ELSE 0 END), 0) AS failed
				FROM agents WHERE rewound_at IS NULL
			) ag
			CROSS JOIN (
				SELECT COUNT(*) AS total,
					COALESCE(SUM(CASE WHEN s.queue_paused = 0 AND EXISTS(SELECT 1 FROM queue q WHERE q.session_id = s.id) THEN 1 ELSE 0 END), 0) AS queued,
					COALESCE(SUM(CASE WHEN NOT (s.queue_paused = 0 AND EXISTS(SELECT 1 FROM queue q WHERE q.session_id = s.id))
						AND (SELECT x.status FROM exchanges x WHERE x.session_id = s.id AND x.removed = 0 ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1) = 'failed'
						THEN 1 ELSE 0 END), 0) AS failed
				FROM sessions s `+mainSummaryWhere+`
			) ss
			WHERE p.id = 1`).
			Scan(&s.Name, &s.Description, &s.CreatedAt, &s.UpdatedAt, &s.AgentCount, &s.RootRunning, &s.RootFailed,
				&s.SessionsTotal, &s.SessionsQueued, &s.SessionsFailed)
		if err == sql.ErrNoRows {
			return s, ErrNotFound
		}
		return s, err
	}
	err := d.ro().QueryRowContext(ctx, `SELECT p.name, p.description, p.created_at, p.updated_at,
		ag.cnt, ag.running, ag.failed
		FROM project p
		CROSS JOIN (
			SELECT COUNT(*) AS cnt,
				COALESCE(MAX(CASE WHEN parent_id IS NULL AND status = 'running' THEN 1 ELSE 0 END), 0) AS running,
				COALESCE(MAX(CASE WHEN parent_id IS NULL AND (status = 'failed' OR (error IS NOT NULL AND error != '' AND substr(error, 1, 8) != 'warning:')) THEN 1 ELSE 0 END), 0) AS failed
			FROM agents WHERE rewound_at IS NULL
		) ag
		WHERE p.id = 1`).
		Scan(&s.Name, &s.Description, &s.CreatedAt, &s.UpdatedAt, &s.AgentCount, &s.RootRunning, &s.RootFailed)
	if err == sql.ErrNoRows {
		return s, ErrNotFound
	}
	return s, err
}

// ProjectName returns only the project's name.
func (d *DB) ProjectName(ctx context.Context) (string, error) {
	var name string
	err := d.ro().QueryRowContext(ctx, `SELECT name FROM project WHERE id = 1`).Scan(&name)
	if err == sql.ErrNoRows {
		return "", ErrNotFound
	}
	return name, err
}

// Touch records project activity.
func (d *DB) Touch(ctx context.Context) error {
	return touchTx(ctx, d.sql, Now())
}

func touchTx(ctx context.Context, x execer, now string) error {
	_, err := x.ExecContext(ctx, `UPDATE project SET updated_at = ? WHERE id = 1`, now)
	return err
}

func (d *DB) Folders(ctx context.Context) ([]Folder, error) {
	rows, err := d.ro().QueryContext(ctx, `SELECT id, label, path FROM folders ORDER BY created_at, rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Folder{}
	for rows.Next() {
		var f Folder
		if err := rows.Scan(&f.ID, &f.Label, &f.Path); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// ReplaceFolders swaps the whole folder set atomically.
func (d *DB) ReplaceFolders(ctx context.Context, folders []Folder) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM folders`); err != nil {
		return err
	}
	now := Now()
	for _, f := range folders {
		id := f.ID
		if id == "" {
			id = NewID("fld")
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO folders (id, label, path, created_at) VALUES (?, ?, ?, ?)`, id, f.Label, f.Path, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}
