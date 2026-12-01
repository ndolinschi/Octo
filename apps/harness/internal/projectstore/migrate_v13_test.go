package projectstore

import (
	"context"
	"regexp"
	"strings"
	"testing"
)

// dropIndexesOn drops the indexes of table whose definition names one of cols,
// so that the columns can be dropped to shape an older database.
func dropIndexesOn(t *testing.T, db *DB, table string, cols []string) {
	t.Helper()
	rows, err := db.sql.Query(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`, table)
	if err != nil {
		t.Fatal(err)
	}
	var drop []string
	for rows.Next() {
		var name, def string
		if err := rows.Scan(&name, &def); err != nil {
			t.Fatal(err)
		}
		for _, c := range cols {
			if regexp.MustCompile(`\b` + c + `\b`).MatchString(def[strings.Index(def, "("):]) {
				drop = append(drop, name)
				break
			}
		}
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range drop {
		exec(t, db, `DROP INDEX `+name)
	}
}

func tableExists(t *testing.T, db *DB, name string) bool {
	t.Helper()
	var n int
	if err := db.sql.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, name).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

func reopen(t *testing.T, dir, pid string) (*Store, *DB) {
	t.Helper()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	db, err := s.Get(context.Background(), pid)
	if err != nil {
		_ = s.Close()
		t.Fatalf("the older database does not open: %v", err)
	}
	return s, db
}

// A database stamped 12 with its own sessions (TestMigrateToSchema13LinksMessagesAndAgents starts from 11 and
// lets schema 12 rebuild them) opens: schema 13 adds its columns in place and creates session_reports, makes the
// newest main session current, assigns the orchestrator's messages and compactions to the session that held their
// turn, and gives a sub-agent an agent session linked to the session and turn it was spawned in; opening again
// adds nothing.
func TestMigrateToSchema13BackfillsProjectSessions(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	db, err := s.Create(ctx, NewProject{Name: "p", ModelsJSON: "{}", MaxDepth: 2, OrchestratorModel: "m"})
	if err != nil {
		t.Fatal(err)
	}
	pid := db.ID()
	orch, _ := db.Orchestrator(ctx)
	exec(t, db, `DELETE FROM sessions`)
	exec(t, db, `DELETE FROM exchanges`)
	// Two memory sessions as schema 12 wrote them: A (closed) and B (newer, open).
	exec(t, db, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason) VALUES ('ses_a', 'first', '2026-11-01T09:00:00.000Z', '2026-11-01T09:10:00.000Z', 1, 'gap')`)
	exec(t, db, `INSERT INTO sessions (id, title, started_at, ended_at, closed, reason) VALUES ('ses_b', 'second', '2026-11-02T09:00:00.000Z', '2026-11-02T09:10:00.000Z', 0, '')`)
	msg := func(role, text, at string) int64 {
		res, err := db.sql.ExecContext(ctx, `INSERT INTO messages (agent_id, role, content_json, created_at) VALUES (?, ?, ?, ?)`, orch.ID, role, string(textRaw(text)), at)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		return id
	}
	u1 := msg("user", "first request", "2026-11-01T09:00:00.000Z")
	a1 := msg("assistant", "first answer", "2026-11-01T09:00:30.000Z")
	u2 := msg("user", "second request", "2026-11-02T09:00:00.000Z")
	a2 := msg("assistant", "second answer", "2026-11-02T09:00:30.000Z")
	for _, e := range []struct {
		id, sid string
		turn    int64
	}{{"exc_1", "ses_a", u1}, {"exc_2", "ses_b", u2}} {
		exec(t, db, `INSERT INTO exchanges (id, session_id, turn_id, request, answer, status, started_at) VALUES (?, ?, ?, 'r', 'a', 'completed', '2026-11-01T09:00:00.000Z')`, e.id, e.sid, e.turn)
	}
	exec(t, db, `INSERT INTO compactions (agent_id, summary, upto_message_id, created_at) VALUES (?, 'sum', ?, '2026-11-01T09:05:00.000Z')`, orch.ID, a1)
	parent := orch.ID
	x, err := db.CreateAgent(ctx, NewAgent{ParentID: &parent, Depth: 1, Role: "worker", Title: "x", Model: "m", Status: StatusCompleted})
	if err != nil {
		t.Fatal(err)
	}
	exec(t, db, `UPDATE agents SET created_at = '2026-11-01T09:00:10.000Z', session_id = '' WHERE id = ?`, x.ID)
	exec(t, db, `DELETE FROM sessions WHERE kind = 'agent'`)

	// Back to schema 12's shape: none of schema 13's columns or tables.
	dropped := map[string][]string{"messages": {"session_id"}, "compactions": {"session_id"}}
	for _, c := range sessionColumns {
		dropped["sessions"] = append(dropped["sessions"], c.name)
	}
	for table, cols := range dropped {
		dropIndexesOn(t, db, table, cols)
		for _, c := range cols {
			exec(t, db, `ALTER TABLE `+table+` DROP COLUMN `+c)
		}
	}
	exec(t, db, `DROP TABLE session_reports`)
	exec(t, db, `PRAGMA user_version = 12`)
	_ = s.Close()

	s, db = reopen(t, dir, pid)
	if !tableExists(t, db, "session_reports") {
		t.Fatal("session_reports missing after the upgrade")
	}
	cols, err := db.columns(ctx, "sessions")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range sessionColumns {
		if !cols[c.name] {
			t.Fatalf("sessions.%s missing after the upgrade", c.name)
		}
	}
	type sess struct {
		kind, parent, agent string
		current             bool
		turn                int64
	}
	read := func(db *DB) map[string]sess {
		rows, err := db.sql.Query(`SELECT id, kind, parent_session_id, agent_id, current, turn_id FROM sessions`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[string]sess{}
		for rows.Next() {
			var id string
			var v sess
			if err := rows.Scan(&id, &v.kind, &v.parent, &v.agent, &v.current, &v.turn); err != nil {
				t.Fatal(err)
			}
			if v.kind == "agent" {
				id = "agent:" + v.agent
			}
			out[id] = v
		}
		return out
	}
	got := read(db)
	if a, b := got["ses_a"], got["ses_b"]; a.kind != "main" || b.kind != "main" || a.current || !b.current {
		t.Fatalf("main sessions = %+v / %+v, want both main and the newer one current", a, b)
	}
	if ag, ok := got["agent:"+x.ID]; !ok || ag.parent != "ses_a" || ag.turn != u1 {
		t.Fatalf("agent session of x = %+v (found %v), want parent ses_a, turn %d; all %+v", ag, ok, u1, got)
	}
	for id, want := range map[int64]string{u1: "ses_a", a1: "ses_a", u2: "ses_b", a2: "ses_b"} {
		var sid string
		if err := db.sql.QueryRow(`SELECT session_id FROM messages WHERE id = ?`, id).Scan(&sid); err != nil || sid != want {
			t.Fatalf("message %d session = %q %v, want %s", id, sid, err, want)
		}
	}
	var compSID string
	if err := db.sql.QueryRow(`SELECT session_id FROM compactions WHERE upto_message_id = ?`, a1).Scan(&compSID); err != nil || compSID != "ses_a" {
		t.Fatalf("compaction session = %q %v, want ses_a", compSID, err)
	}
	if v, _ := userVersion(ctx, db.sql); v != SchemaVersion {
		t.Fatalf("user_version = %d", v)
	}
	_ = s.Close()

	s, db = reopen(t, dir, pid)
	defer s.Close()
	if again := read(db); len(again) != len(got) {
		t.Fatalf("second open changed the sessions: %+v, was %+v", again, got)
	}
}
