package projectstore

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

var queryIndexNames = []string{
	"usage_agent",
	"sessions_root_agent",
	"sessions_parent",
	"sessions_agent",
	"messages_session_id",
	"exchanges_session_live",
}

func TestFreshDatabaseHasSchema16QueryIndexes(t *testing.T) {
	ctx := context.Background()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	db, err := s.Create(ctx, NewProject{Name: "p", ModelsJSON: "{}", MaxDepth: 1, OrchestratorModel: "m"})
	if err != nil {
		t.Fatal(err)
	}
	if v, err := userVersion(ctx, db.sql); err != nil || v != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", v, err, SchemaVersion)
	}
	assertQueryIndexes(t, db)
}

func TestMigrateV16AddsQueryIndexesAndPlansUseUsageAgent(t *testing.T) {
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
	orch, err := db.Orchestrator(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Enough rows that the planner would scan usage without usage_agent.
	for i := 0; i < 40; i++ {
		a, err := db.CreateAgent(ctx, NewAgent{ParentID: &orch.ID, Depth: 1, Role: "worker", Title: fmt.Sprintf("w%d", i), Model: "m", Status: StatusCompleted})
		if err != nil {
			t.Fatal(err)
		}
		for j := 0; j < 15; j++ {
			if err := db.Exec_(ctx, `INSERT INTO usage (agent_id, model, source, input_tokens, output_tokens, created_at) VALUES (?, 'm', 'api', 1, 1, ?)`,
				a.ID, Now()); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A schema-15 database as an older binary left it: no query indexes, stamp 15
	// (including a #65 database that created the session indexes unversioned).
	for _, name := range queryIndexNames {
		if err := db.Exec_(ctx, `DROP INDEX IF EXISTS `+name); err != nil {
			t.Fatalf("drop %s: %v", name, err)
		}
	}
	if err := db.Exec_(ctx, `PRAGMA user_version = 15`); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()

	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	db, err = s.Get(ctx, pid)
	if err != nil {
		t.Fatalf("schema 15 does not open: %v", err)
	}
	if v, err := userVersion(ctx, db.sql); err != nil || v != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", v, err, SchemaVersion)
	}
	assertQueryIndexes(t, db)

	usagePlan := explain(t, db, `SELECT NULLIF(u.served_model, '') FROM usage u WHERE u.agent_id = ? AND u.source = 'api' AND u.role IS NULL
		AND COALESCE(u.route_trigger, '') <> 'compact' ORDER BY u.id DESC LIMIT 1`, orch.ID)
	if !strings.Contains(usagePlan, "usage_agent") || hasUnindexedScan(usagePlan, "u") {
		t.Fatalf("usage last-row plan did not use usage_agent:\n%s", usagePlan)
	}
	agentsPlan := explain(t, db, agentSelect+` WHERE a.rewound_at IS NULL ORDER BY a.rowid`)
	if !strings.Contains(agentsPlan, "usage_agent") || hasUnindexedScan(agentsPlan, "u") || hasUnindexedScan(agentsPlan, "u2") {
		t.Fatalf("Agents() plan did not use usage_agent:\n%s", agentsPlan)
	}

	// A second open of a stamped-16 database is a no-op.
	_ = s.Close()
	s2, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	db2, err := s2.Get(ctx, pid)
	if err != nil {
		t.Fatal(err)
	}
	assertQueryIndexes(t, db2)
}

func TestMigrateV16AddsUsageAgentOnV15WithSessionIndexes(t *testing.T) {
	// #65 created the session indexes unversioned while leaving user_version at 15.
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
	if err := db.Exec_(ctx, `DROP INDEX IF EXISTS usage_agent`); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec_(ctx, `PRAGMA user_version = 15`); err != nil {
		t.Fatal(err)
	}
	_ = s.Close()

	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	db, err = s.Get(ctx, pid)
	if err != nil {
		t.Fatalf("schema 15 with session indexes does not open: %v", err)
	}
	if v, err := userVersion(ctx, db.sql); err != nil || v != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", v, err, SchemaVersion)
	}
	assertQueryIndexes(t, db)
}

func assertQueryIndexes(t *testing.T, db *DB) {
	t.Helper()
	for _, name := range queryIndexNames {
		var n int
		if err := db.sql.QueryRowContext(context.Background(), `SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&n); err != nil || n != 1 {
			t.Fatalf("index %s missing: %d %v", name, n, err)
		}
	}
}

func explain(t *testing.T, db *DB, q string, args ...any) string {
	t.Helper()
	rows, err := db.sql.QueryContext(context.Background(), "EXPLAIN QUERY PLAN "+q, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var b strings.Builder
	cols, _ := rows.Columns()
	dest := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range dest {
		ptrs[i] = &dest[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		for i, v := range dest {
			if i > 0 {
				b.WriteByte(' ')
			}
			switch x := v.(type) {
			case []byte:
				b.Write(x)
			default:
				fmt.Fprintf(&b, "%v", x)
			}
		}
		b.WriteByte('\n')
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// hasUnindexedScan reports a SCAN of alias that does not name an index (SEARCH … USING INDEX is fine).
func hasUnindexedScan(plan, alias string) bool {
	for _, line := range strings.Split(plan, "\n") {
		low := strings.ToLower(line)
		if !strings.Contains(low, "scan "+alias) && !strings.Contains(low, "scan table "+alias) {
			continue
		}
		if strings.Contains(low, "using index") || strings.Contains(low, "using covering index") {
			continue
		}
		return true
	}
	return false
}
