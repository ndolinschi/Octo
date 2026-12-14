package projectstore

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

var perfIndexNames = []string{
	"changes_created",
	"changes_session",
	"usage_agent_api",
	"agents_running",
	"agents_roots",
	"sessions_main_list",
	"sessions_working",
	"command_runs_running",
	"plans_session_created",
	"side_messages_side",
}

func TestMigrateV17PerfIndexesAndQueryPlans(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	db, err := s.Create(ctx, NewProject{Name: "p", ModelsJSON: "{}", MaxDepth: 1, OrchestratorModel: "m"})
	if err != nil {
		t.Fatal(err)
	}
	pid := db.ID()
	for _, name := range perfIndexNames {
		if err := db.Exec_(ctx, `DROP INDEX IF EXISTS `+name); err != nil {
			t.Fatalf("drop %s: %v", name, err)
		}
	}
	if err := db.Exec_(ctx, `PRAGMA user_version = 16`); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()

	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	db2, err := s2.Get(ctx, pid)
	if err != nil {
		t.Fatalf("schema 16 open: %v", err)
	}
	if v, err := userVersion(ctx, db2.sql); err != nil || v != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", v, err, SchemaVersion)
	}
	for _, name := range perfIndexNames {
		var n int
		if err := db2.ro().QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&n); err != nil || n != 1 {
			t.Fatalf("index %s missing: %d %v", name, n, err)
		}
	}

	plan := explain(t, db2, `SELECT id FROM command_runs WHERE status = 'running' ORDER BY started_at DESC`)
	if !strings.Contains(plan, "command_runs_running") {
		t.Fatalf("expected command_runs_running index:\n%s", plan)
	}
	plan = explain(t, db2, `SELECT id FROM changes WHERE session_id = ? ORDER BY id`, "ses_1")
	if !strings.Contains(plan, "changes_session") {
		t.Fatalf("expected changes_session index:\n%s", plan)
	}
	plan = explain(t, db2, `SELECT id FROM agents WHERE status = 'running'`)
	if !strings.Contains(plan, "agents_running") {
		t.Fatalf("expected agents_running index:\n%s", plan)
	}
}

func TestStoreIdleLRUEvictionRespectsActiveCheck(t *testing.T) {
	ctx := context.Background()
	s, err := OpenWith(t.TempDir(), OpenOptions{MaxOpenDBs: 2})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.evictGrace = 0 // allow immediate eviction in test

	ids := make([]string, 4)
	for i := range ids {
		db, err := s.Create(ctx, NewProject{Name: fmt.Sprintf("p%d", i), ModelsJSON: "{}", MaxDepth: 1})
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = db.ID()
	}
	// Pin ids[0] as active so it is never evicted even when oldest.
	s.SetActiveCheck(func(pid string) bool { return pid == ids[0] })

	if _, err := s.Get(ctx, ids[0]); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids[1:] {
		if _, err := s.Get(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	s.mu.RLock()
	_, activeStillOpen := s.dbs[ids[0]]
	openCount := len(s.dbs)
	s.mu.RUnlock()
	if !activeStillOpen {
		t.Fatalf("active project %s was evicted", ids[0])
	}
	if openCount > 2 {
		t.Fatalf("open DB count = %d, want <= 2", openCount)
	}
}
