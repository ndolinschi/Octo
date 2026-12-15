package projectstore

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// Session kinds and states (project sessions, schema 13; queued: schema 15).
const (
	KindMain  = "main"
	KindAgent = "agent"

	SessionWorking = "working"
	SessionWaiting = "waiting"
	SessionQueued  = "queued"
	SessionIdle    = "idle"
	SessionFailed  = "failed"
	SessionStopped = "stopped"
)

// Memory modes of a main session (schema 15; only "on" changes behaviour before memory modes are built).
const (
	MemoryOn   = "on"
	MemoryRead = "read"
	MemoryOff  = "off"
)

// ValidMemoryMode reports whether m is a memory mode.
func ValidMemoryMode(m string) bool { return m == MemoryOn || m == MemoryRead || m == MemoryOff }

// ErrSessionCurrent: the session is the project's default (formerly "current") main session, which cannot be
// archived or deleted.
var ErrSessionCurrent = errors.New("projectstore: the session is the default")

// SessionWorkspace names the workspace a main session's files are in (schema 15: always the shared one until
// worktrees are built).
type SessionWorkspace struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Title  string `json:"title"`
	Branch string `json:"branch,omitempty"`
}

// SessionInfo is a session of the project as the sessions API shows it. A main session is a conversation with
// the orchestrator; an agent session is the session of one sub-agent, linked to the main session whose turn
// spawned it (ParentSessionID) and to that turn (TurnID, 0 when the data did not say).
type SessionInfo struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"`
	ParentSessionID string `json:"parent_session_id,omitempty"`
	AgentID         string `json:"agent_id,omitempty"`
	TurnID          int64  `json:"turn_id,omitempty"`
	Title           string `json:"title"`
	State           string `json:"state"`
	Model           string `json:"model"`
	StartedAt       string `json:"started_at"`
	LastActivityAt  string `json:"last_activity_at"`
	Exchanges       int    `json:"exchanges"`
	Children        int    `json:"children"`
	// Default: the main session that takes what is sent to the project without a session. Current is its old
	// name, kept with the same value for one release.
	Default  bool `json:"default"`
	Current  bool `json:"current"`
	Archived bool `json:"archived"`
	// Summary is the summary a /clear wrote when it ended a main session ("" otherwise).
	Summary string `json:"summary,omitempty"`
	// Main sessions (schema 15): the root agent that runs it ("" until its first turn for a session made before
	// schema 15 without messages), its workspace, memory mode, mode ("": the project's) and queue.
	RootAgentID     string            `json:"root_agent_id,omitempty"`
	Workspace       *SessionWorkspace `json:"workspace,omitempty"`
	Memory          string            `json:"memory,omitempty"`
	MemoryInherited bool              `json:"memory_inherited,omitempty"`
	Mode            string            `json:"mode"`
	Queued          int               `json:"queued"`
	QueuePaused     bool              `json:"queue_paused"`
}

const infoSelect = `SELECT s.id, s.kind, s.parent_session_id, s.agent_id, s.turn_id, s.title, s.state,
	COALESCE(NULLIF(s.model, ''), lx.model, (SELECT a.model FROM agents a WHERE a.id = s.root_agent_id), ''),
	s.started_at, s.ended_at, s.current, s.archived, s.summary,
	(SELECT COUNT(*) FROM exchanges x WHERE x.session_id = s.id AND x.removed = 0),
	(SELECT COUNT(*) FROM sessions c WHERE c.parent_session_id = s.id AND c.kind = 'agent'
		AND EXISTS (SELECT 1 FROM agents a WHERE a.id = c.agent_id AND a.rewound_at IS NULL)),
	COALESCE(lx.status, ''),
	s.root_agent_id, s.workspace_id,
	COALESCE(w.kind, CASE WHEN s.workspace_id IN ('', 'shared') THEN 'shared' ELSE 'worktree' END),
	COALESCE(NULLIF(w.title, ''), CASE WHEN s.workspace_id IN ('', 'shared') THEN 'Main checkout' ELSE s.workspace_id END),
	CASE WHEN s.workspace_id IN ('', 'shared') THEN '' ELSE COALESCE((SELECT wf.branch FROM workspace_folders wf WHERE wf.workspace_id = s.workspace_id AND wf.branch != '' ORDER BY wf.rowid LIMIT 1), '') END,
	s.memory_mode, s.mode, s.queue_paused, (SELECT COUNT(*) FROM queue q WHERE q.session_id = s.id)
	FROM sessions s
	LEFT JOIN workspaces w ON w.id = s.workspace_id
	LEFT JOIN exchanges lx ON lx.rowid = (SELECT x.rowid FROM exchanges x WHERE x.session_id = s.id AND x.removed = 0 ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1)`

func scanInfo(sc interface{ Scan(...any) error }) (SessionInfo, error) {
	var i SessionInfo
	var last, workspace, wsKind, wsTitle, wsBranch string
	if err := sc.Scan(&i.ID, &i.Kind, &i.ParentSessionID, &i.AgentID, &i.TurnID, &i.Title, &i.State, &i.Model, &i.StartedAt, &i.LastActivityAt,
		&i.Current, &i.Archived, &i.Summary, &i.Exchanges, &i.Children, &last,
		&i.RootAgentID, &workspace, &wsKind, &wsTitle, &wsBranch, &i.Memory, &i.Mode, &i.QueuePaused, &i.Queued); err != nil {
		return i, err
	}
	if i.Title == "" {
		i.Title = "New session"
	}
	i.Default = i.Current
	if i.Kind == KindMain {
		switch last {
		case ExchangeFailed:
			i.State = SessionFailed
		case ExchangeStopped:
			i.State = SessionStopped
		default:
			i.State = SessionIdle
		}
		if workspace == "" {
			workspace = SharedWorkspace
		}
		if wsKind == "" {
			wsKind = "shared"
		}
		if wsTitle == "" {
			wsTitle = "Main checkout"
		}
		i.Workspace = &SessionWorkspace{ID: workspace, Kind: wsKind, Title: wsTitle, Branch: wsBranch}
		if i.Memory == "" {
			i.Memory = MemoryOn
		}
		// Every project's default for new sessions is "on" until memory modes are built (spec section 5).
		i.MemoryInherited = i.Memory == MemoryOn
	} else {
		i.Memory, i.Mode, i.RootAgentID = "", "", ""
	}
	return i, nil
}

// ensureCurrentMain returns the current main session, making one current when none is (the newest, else a
// new empty one).
func ensureCurrentMain(ctx context.Context, x txer) (string, error) {
	var sid string
	err := x.QueryRowContext(ctx, `SELECT id FROM sessions WHERE kind = 'main' AND current = 1 ORDER BY started_at DESC, rowid DESC LIMIT 1`).Scan(&sid)
	if err == nil {
		return sid, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	err = x.QueryRowContext(ctx, `SELECT id FROM sessions WHERE kind = 'main' ORDER BY started_at DESC, rowid DESC LIMIT 1`).Scan(&sid)
	switch {
	case err == nil:
		_, err = x.ExecContext(ctx, `UPDATE sessions SET current = (id = ?) WHERE kind = 'main'`, sid)
		return sid, err
	case errors.Is(err, sql.ErrNoRows):
		sid, now := NewID("ses"), Now()
		_, err = x.ExecContext(ctx, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason, current) VALUES (?, '', ?, ?, 0, '', 1)`, sid, now, now)
		return sid, err
	}
	return "", err
}

// isOrchestrator says whether the agent row is a root agent (unknown ids are not).
func isOrchestrator(ctx context.Context, x txer, agentID string) bool {
	var root bool
	if err := x.QueryRowContext(ctx, `SELECT parent_id IS NULL FROM agents WHERE id = ?`, agentID).Scan(&root); err != nil {
		return false
	}
	return root
}

// sessionOfRoot is the main session a root agent runs (schema 15), else the default session (a root that was
// never linked: a database written before the back-fill could link it).
func sessionOfRoot(ctx context.Context, x txer, agentID string) (string, error) {
	var sid string
	err := x.QueryRowContext(ctx, `SELECT id FROM sessions WHERE kind = 'main' AND root_agent_id = ? ORDER BY rowid LIMIT 1`, agentID).Scan(&sid)
	if err == nil {
		return sid, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	return ensureCurrentMain(ctx, x)
}

func (d *DB) currentMainReadFirst(ctx context.Context) (string, error) {
	var sid string
	err := d.ro().QueryRowContext(ctx, `SELECT id FROM sessions WHERE kind = 'main' AND current = 1 ORDER BY started_at DESC, rowid DESC LIMIT 1`).Scan(&sid)
	if err == nil {
		return sid, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	return ensureCurrentMain(ctx, d.sql)
}

// scopeSession is the main session a root agent's conversation is read from ("" for any other agent).
func (d *DB) scopeSession(ctx context.Context, agentID string) (string, error) {
	var isRoot bool
	var sid string
	err := d.ro().QueryRowContext(ctx, `SELECT a.parent_id IS NULL,
		COALESCE((SELECT s.id FROM sessions s WHERE s.kind = 'main' AND s.root_agent_id = a.id ORDER BY s.rowid LIMIT 1), '')
		FROM agents a WHERE a.id = ?`, agentID).Scan(&isRoot, &sid)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !isRoot) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if sid != "" {
		return sid, nil
	}
	return d.currentMainReadFirst(ctx)
}

// CurrentSessionID is the id of the default main session (created when the project has none yet).
func (d *DB) CurrentSessionID(ctx context.Context) (string, error) {
	return d.currentMainReadFirst(ctx)
}

// DefaultSessionID is CurrentSessionID under its schema-15 name.
func (d *DB) DefaultSessionID(ctx context.Context) (string, error) {
	return d.currentMainReadFirst(ctx)
}

// SessionOfAgentRow is the main session an agent works in (agents.session_id; the default for an agent that has none).
func (d *DB) SessionOfAgentRow(ctx context.Context, agentID string) (string, error) {
	var sid string
	err := d.ro().QueryRowContext(ctx, `SELECT session_id FROM agents WHERE id = ?`, agentID).Scan(&sid)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if sid == "" {
		return d.currentMainReadFirst(ctx)
	}
	return sid, nil
}

// RootAgent returns the root agent of a main session ("": the default session). A session that has none yet (made
// before schema 15 and never run) gets one now, copied from the default's root (role, model, tier). ErrNotFound
// for an unknown or agent session.
func (d *DB) RootAgent(ctx context.Context, sid string) (Agent, error) {
	if sid == "" {
		var err error
		if sid, err = d.currentMainReadFirst(ctx); err != nil {
			return Agent{}, err
		}
	}
	var kind, root string
	err := d.ro().QueryRowContext(ctx, `SELECT kind, root_agent_id FROM sessions WHERE id = ?`, sid).Scan(&kind, &root)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && kind != KindMain) {
		return Agent{}, ErrNotFound
	}
	if err != nil {
		return Agent{}, err
	}
	if root != "" {
		a, err := d.Agent(ctx, root)
		if err == nil || !errors.Is(err, ErrNotFound) {
			return a, err
		}
	}
	return d.linkRoot(ctx, sid)
}

// linkRoot gives a main session its root agent: the project's only unlinked root when there is one (a database
// whose orchestrator was created before the session existed), else a new row copied from another root.
func (d *DB) linkRoot(ctx context.Context, sid string) (Agent, error) {
	var id string
	err := d.sql.QueryRowContext(ctx, `SELECT a.id FROM agents a WHERE a.parent_id IS NULL AND a.session_id = ''
		AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.root_agent_id = a.id) ORDER BY a.rowid LIMIT 1`).Scan(&id)
	switch {
	case err == nil:
	case errors.Is(err, sql.ErrNoRows):
		var role, model string
		var tier sql.NullString
		if err := d.sql.QueryRowContext(ctx, `SELECT role, model, tier FROM agents WHERE parent_id IS NULL ORDER BY rowid LIMIT 1`).Scan(&role, &model, &tier); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				role = OrchestratorRole
			} else {
				return Agent{}, err
			}
		}
		var t *Tier
		if tier.Valid {
			v := Tier(tier.String)
			t = &v
		}
		a, err := d.CreateAgent(ctx, NewAgent{Role: role, Model: model, Tier: t, Status: StatusIdle, SessionID: sid})
		if err != nil {
			return Agent{}, err
		}
		id = a.ID
	default:
		return Agent{}, err
	}
	if _, err := d.sql.ExecContext(ctx, `UPDATE agents SET session_id = ? WHERE id = ?`, sid, id); err != nil {
		return Agent{}, err
	}
	if _, err := d.sql.ExecContext(ctx, `UPDATE sessions SET root_agent_id = ? WHERE id = ?`, id, sid); err != nil {
		return Agent{}, err
	}
	return d.Agent(ctx, id)
}

// NewMainSession is what POST /sessions creates: a main session with its own root agent (model copied from the
// default's root unless given), in the shared workspace, made the default only with makeDefault. It returns the
// session and the one that was the default before ("" when it did not change).
type NewMainSession struct {
	Title       string
	Model       string
	Mode        string
	Memory      string
	WorkspaceID string
	MakeDefault bool
}

// CreateMainSession creates a main session (see NewMainSession).
func (d *DB) CreateMainSession(ctx context.Context, in NewMainSession) (info SessionInfo, previous string, err error) {
	def, err := d.RootAgent(ctx, "")
	if err != nil {
		return SessionInfo{}, "", err
	}
	model := in.Model
	if model == "" {
		model = def.Model
	}
	memory := in.Memory
	if !ValidMemoryMode(memory) {
		memory = MemoryOn
	}
	ws := in.WorkspaceID
	if ws == "" {
		ws = SharedWorkspace
	}
	sid, now := NewID("ses"), Now()
	titled := 0
	if in.Title != "" {
		titled = 1
	}
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return SessionInfo{}, "", err
	}
	defer func() { _ = tx.Rollback() }()
	cur, err := ensureCurrentMain(ctx, tx)
	if err != nil {
		return SessionInfo{}, "", err
	}
	root := NewID("agt")
	if _, err := tx.ExecContext(ctx, `INSERT INTO agents (id, parent_id, depth, role, title, task, model, tier, status, created_at, session_id)
		VALUES (?, NULL, 0, ?, ?, '', ?, ?, 'idle', ?, ?)`, root, def.Role, def.Title, model, tierValue(def.Tier), now, sid); err != nil {
		return SessionInfo{}, "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason, kind, current, title_edited,
		workspace_id, memory_mode, mode, root_agent_id, model) VALUES (?, ?, ?, ?, 0, '', 'main', 0, ?, ?, ?, ?, ?, ?)`,
		sid, in.Title, now, now, titled, ws, memory, in.Mode, root, in.Model); err != nil {
		return SessionInfo{}, "", err
	}
	if in.MakeDefault {
		if _, err := tx.ExecContext(ctx, `UPDATE sessions SET current = (id = ?) WHERE kind = 'main'`, sid); err != nil {
			return SessionInfo{}, "", err
		}
		previous = cur
	}
	if err := touchTx(ctx, tx, now); err != nil {
		return SessionInfo{}, "", err
	}
	if err := tx.Commit(); err != nil {
		return SessionInfo{}, "", err
	}
	info, err = d.SessionInfoOf(ctx, sid)
	return info, previous, err
}

func tierValue(t *Tier) any {
	if t == nil {
		return nil
	}
	return string(*t)
}

// SetSessionSettings changes what a main session runs with from its next turn: model ("" keeps it; sessions.model),
// mode ("" is the project's; nil keeps it) and memory mode (nil keeps it).
func (d *DB) SetSessionSettings(ctx context.Context, sid string, model string, mode, memory *string) error {
	set := newSetter()
	if mode != nil {
		set.add("mode", *mode)
	}
	if memory != nil {
		set.add("memory_mode", *memory)
	}
	if mode != nil || memory != nil {
		if err := set.exec(ctx, d.sql, "sessions", "id = ? AND kind = 'main'", sid); err != nil {
			return err
		}
	}
	if model != "" {
		if _, err := d.sql.ExecContext(ctx, `UPDATE sessions SET model = ? WHERE id = ? AND kind = 'main'`, model, sid); err != nil {
			return err
		}
	}
	return nil
}

// SessionProjectDefaults holds the minimal project columns needed to build SessionView/SessionModesReport
// without reading project instructions, memory_json, folders, or notes.
type SessionProjectDefaults struct {
	ModelsJSON string
	Mode       string
	Access     string
}

// SessionProjectDefaults reads only models_json, mode, and access from the project row.
func (d *DB) SessionProjectDefaults(ctx context.Context) (SessionProjectDefaults, error) {
	var out SessionProjectDefaults
	err := d.ro().QueryRowContext(ctx, `SELECT models_json, mode, access FROM project WHERE id = 1`).
		Scan(&out.ModelsJSON, &out.Mode, &out.Access)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	return out, err
}

// SessionModel is the orchestrator model chosen for a main session ("": the project's).
func (d *DB) SessionModel(ctx context.Context, sid string) (model, mode string, err error) {
	err = d.ro().QueryRowContext(ctx, `SELECT model, mode FROM sessions WHERE id = ? AND kind = 'main'`, sid).Scan(&model, &mode)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrNotFound
	}
	return model, mode, err
}

// SessionModels batch-loads explicit per-session model overrides (sessions.model) for main sessions.
func (d *DB) SessionModels(ctx context.Context, sids []string) (map[string]string, error) {
	out := make(map[string]string, len(sids))
	if len(sids) == 0 {
		return out, nil
	}
	const chunkSize = 400
	for start := 0; start < len(sids); start += chunkSize {
		end := min(start+chunkSize, len(sids))
		chunk := sids[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		q := `SELECT id, model FROM sessions WHERE kind = 'main' AND id IN (?` + strings.Repeat(`,?`, len(chunk)-1) + `)`
		rows, err := d.ro().QueryContext(ctx, q, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, model string
			if err := rows.Scan(&id, &model); err != nil {
				_ = rows.Close()
				return nil, err
			}
			out[id] = model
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

// SessionInfoOf returns one session; ErrNotFound when there is none.
func (d *DB) SessionInfoOf(ctx context.Context, id string) (SessionInfo, error) {
	i, err := scanInfo(d.ro().QueryRowContext(ctx, infoSelect+` WHERE s.id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return i, ErrNotFound
	}
	return i, err
}

// SessionOfAgent returns the agent session of a sub-agent; ErrNotFound when it has none.
func (d *DB) SessionOfAgent(ctx context.Context, agentID string) (SessionInfo, error) {
	i, err := scanInfo(d.ro().QueryRowContext(ctx, infoSelect+` WHERE s.kind = 'agent' AND s.agent_id = ?`, agentID))
	if errors.Is(err, sql.ErrNoRows) {
		return i, ErrNotFound
	}
	return i, err
}

// SessionFilter narrows ListSessions. Archived: "" (default) lists the sessions that are not archived, "true"
// only the archived ones, "all" both. Limit 0 means 50 (at most 200; with a State filter the caller filters
// afterwards, so no limit is applied here when Limit is negative).
type SessionFilter struct {
	Kind, Archived, Before string
	ParentID               string
	Limit                  int
}

// ListSessions lists sessions newest first (by start). A main session that holds no exchange is listed while it
// is the default or has a root agent (it was made addressable: schema 15); agent sessions of rewound agents are
// left out.
func (d *DB) ListSessions(ctx context.Context, f SessionFilter) ([]SessionInfo, error) {
	where := []string{`(s.kind = 'main' AND (s.current = 1 OR s.root_agent_id != '' OR EXISTS (SELECT 1 FROM exchanges x WHERE x.session_id = s.id))
		OR s.kind = 'agent' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = s.agent_id AND a.rewound_at IS NULL))`}
	var args []any
	if f.Kind == KindMain || f.Kind == KindAgent {
		where = append(where, `s.kind = ?`)
		args = append(args, f.Kind)
	}
	switch f.Archived {
	case "all":
	case "true":
		where = append(where, `s.archived = 1`)
	default:
		where = append(where, `s.archived = 0`)
	}
	if f.Before != "" {
		where = append(where, `s.started_at < ?`)
		args = append(args, f.Before)
	}
	if f.ParentID != "" {
		where = append(where, `s.parent_session_id = ?`)
		args = append(args, f.ParentID)
	}
	q := infoSelect + ` WHERE ` + strings.Join(where, ` AND `) + ` ORDER BY s.started_at DESC, s.rowid DESC`
	if f.Limit >= 0 {
		limit := f.Limit
		if limit == 0 || limit > 200 {
			limit = 50
		}
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := d.ro().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SessionInfo{}
	for rows.Next() {
		i, err := scanInfo(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// ChildSessions lists the agent sessions a main session started, oldest first.
func (d *DB) ChildSessions(ctx context.Context, parent string) ([]SessionInfo, error) {
	rows, err := d.ro().QueryContext(ctx, infoSelect+` WHERE s.kind = 'agent' AND s.parent_session_id = ?
		AND EXISTS (SELECT 1 FROM agents a WHERE a.id = s.agent_id AND a.rewound_at IS NULL) ORDER BY s.started_at, s.rowid`, parent)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SessionInfo{}
	for rows.Next() {
		i, err := scanInfo(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// SetCurrentSession makes a main session current (resume): it is reopened and unarchived. It returns the session that was current before. ErrNotFound for an unknown or agent session.
func (d *DB) SetCurrentSession(ctx context.Context, id string) (previous string, err error) {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	var kind string
	if err := tx.QueryRowContext(ctx, `SELECT kind FROM sessions WHERE id = ?`, id).Scan(&kind); errors.Is(err, sql.ErrNoRows) || kind != KindMain {
		return "", ErrNotFound
	} else if err != nil {
		return "", err
	}
	if previous, err = ensureCurrentMain(ctx, tx); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sessions SET current = (id = ?) WHERE kind = 'main'`, id); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sessions SET closed = 0, archived = 0 WHERE id = ?`, id); err != nil {
		return "", err
	}
	return previous, tx.Commit()
}

// UnarchiveSession takes a main session out of the archive (a message sent to it does).
func (d *DB) UnarchiveSession(ctx context.Context, id string) error {
	_, err := d.sql.ExecContext(ctx, `UPDATE sessions SET archived = 0 WHERE id = ? AND archived = 1`, id)
	return err
}

// PatchSession edits a session's title (the person's title is kept when the first request would rename it)
// and its archive flag. The current main session cannot be archived (ErrSessionCurrent).
func (d *DB) PatchSession(ctx context.Context, id string, title *string, archived *bool) (SessionInfo, error) {
	cur, err := d.SessionInfoOf(ctx, id)
	if err != nil {
		return cur, err
	}
	if archived != nil && *archived && cur.Current && cur.Kind == KindMain {
		return cur, ErrSessionCurrent
	}
	set := newSetter()
	if title != nil {
		set.add("title", *title)
		set.add("title_edited", 1)
	}
	if archived != nil {
		set.add("archived", *archived)
	}
	if err := set.exec(ctx, d.sql, "sessions", "id = ?", id); err != nil {
		return cur, err
	}
	return d.SessionInfoOf(ctx, id)
}

// ShouldAutoNameSession reports whether id is a main session on its first exchange whose title was not
// manually edited by the user.
func (d *DB) ShouldAutoNameSession(ctx context.Context, id string) (bool, error) {
	if id == "" {
		return false, nil
	}
	var kind string
	var edited bool
	var exchanges int
	err := d.ro().QueryRowContext(ctx, `SELECT s.kind, s.title_edited,
		(SELECT COUNT(*) FROM exchanges e WHERE e.session_id = s.id AND e.removed = 0)
		FROM sessions s WHERE s.id = ?`, id).Scan(&kind, &edited, &exchanges)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return kind == KindMain && !edited && exchanges <= 1, nil
}

// SetAutoSessionTitle sets a session's title only if it has not been manually edited (title_edited = 0).
// It returns whether a row was updated.
func (d *DB) SetAutoSessionTitle(ctx context.Context, id, title string) (bool, error) {
	title = strings.TrimSpace(title)
	if id == "" || title == "" {
		return false, nil
	}
	res, err := d.sql.ExecContext(ctx, `UPDATE sessions SET title = ? WHERE id = ? AND title_edited = 0`, title, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// MainSessionStatus is the minimal per-session state needed when a project has
// active turns or pending attention items.
type MainSessionStatus struct {
	ID         string
	Queued     bool
	LastStatus string
}

const mainSummaryWhere = `WHERE s.kind = 'main' AND s.archived = 0
	AND (s.current = 1 OR s.root_agent_id != '' OR EXISTS (SELECT 1 FROM exchanges x WHERE x.session_id = s.id))`

// SummarizeMainSessions computes (total, queued, failed) across non-archived
// main sessions in a single SQL aggregation query when no sessions are active
// or awaiting user input.
func (d *DB) SummarizeMainSessions(ctx context.Context) (total, queued, failed int, err error) {
	err = d.ro().QueryRowContext(ctx, `SELECT
		COUNT(*),
		COALESCE(SUM(CASE WHEN s.queue_paused = 0 AND EXISTS(SELECT 1 FROM queue q WHERE q.session_id = s.id) THEN 1 ELSE 0 END), 0),
		COALESCE(SUM(CASE WHEN NOT (s.queue_paused = 0 AND EXISTS(SELECT 1 FROM queue q WHERE q.session_id = s.id))
			AND (SELECT x.status FROM exchanges x WHERE x.session_id = s.id AND x.removed = 0 ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1) = 'failed'
			THEN 1 ELSE 0 END), 0)
		FROM sessions s `+mainSummaryWhere).Scan(&total, &queued, &failed)
	return total, queued, failed, err
}

// MainSessionStatuses returns minimal status rows for non-archived main sessions
// without running infoSelect's workspace, child, model, or count subqueries.
func (d *DB) MainSessionStatuses(ctx context.Context) ([]MainSessionStatus, error) {
	rows, err := d.ro().QueryContext(ctx, `SELECT s.id,
		(s.queue_paused = 0 AND EXISTS(SELECT 1 FROM queue q WHERE q.session_id = s.id)),
		COALESCE((SELECT x.status FROM exchanges x WHERE x.session_id = s.id AND x.removed = 0 ORDER BY x.started_at DESC, x.rowid DESC LIMIT 1), '')
		FROM sessions s `+mainSummaryWhere)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MainSessionStatus{}
	for rows.Next() {
		var row MainSessionStatus
		if err := rows.Scan(&row.ID, &row.Queued, &row.LastStatus); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}
