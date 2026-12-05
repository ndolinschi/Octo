package projectstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var (
	benchSinkInt int
	benchSinkAny any
)

func BenchmarkNormalizeContent(b *testing.B) {
	payloads := [][]byte{
		[]byte(`[{"type":"text","text":"Let me inspect the repository layout and check the tests."},{"type":"tool_use","id":"toolu_01ABC","name":"read_file","input":{"path":"apps/harness/internal/project/service.go","start":1,"end":120}}]`),
		[]byte(`[{"type":"tool_result","tool_use_id":"toolu_01ABC","content":[{"type":"text","text":"line 1: package project\n"},{"type":"text","text":"line 2: import (\n"},{"type":"text","text":"line 3: \t\"context\"\n"},{"type":"text","text":"line 4: )\n"},{"type":"text","text":"line 5: // Service\n"},{"type":"text","text":"line 6: type Service struct {}\n"},{"type":"text","text":"line 7: func New() {}\n"},{"type":"text","text":"line 8: // end\n"}],"is_error":false}]`),
		[]byte(`[{"type":"tool_result","tool_use_id":"toolu_02XYZ","content":"Command exited with status 0\nok\tgithub.com/ndolinschi/Octo/apps/harness/internal/projectstore\t0.123s","is_error":false}]`),
		[]byte(`"Plain string user message about deployment and budget."`),
		[]byte(`[{"type":"text","text":""},{"type":"thinking","thinking":"ignored"},{"type":"text","text":"Done! All checks pass."}]`),
	}
	b.ReportAllocs()
	b.ResetTimer()
	var total int
	for i := 0; i < b.N; i++ {
		raw := payloads[i%len(payloads)]
		blocks := NormalizeContent(raw)
		total += len(blocks)
	}
	benchSinkInt = total
}

func BenchmarkStoreGet(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	ids := make([]string, 10)
	for i := range ids {
		db, err := s.Create(ctx, NewProject{
			Name:              fmt.Sprintf("proj-%d", i),
			ModelsJSON:        `{}`,
			MaxDepth:          3,
			OrchestratorModel: "claude-sonnet-4-5",
		})
		if err != nil {
			b.Fatal(err)
		}
		ids[i] = db.ID()
		if _, err := s.Get(ctx, ids[i]); err != nil {
			b.Fatal(err)
		}
	}

	b.Run("serial", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			db, err := s.Get(ctx, ids[i%len(ids)])
			if err != nil || db == nil {
				b.Fatalf("Get: db=%v err=%v", db, err)
			}
			benchSinkAny = db
		}
	})

	b.Run("parallel", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			i := 0
			for pb.Next() {
				db, err := s.Get(ctx, ids[i%len(ids)])
				if err != nil || db == nil {
					b.Errorf("Get: db=%v err=%v", db, err)
					return
				}
				i++
			}
		})
	})
}

func BenchmarkMessages(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "msgs",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}
	orch, err := db.Orchestrator(ctx)
	if err != nil {
		b.Fatal(err)
	}

	userRaw := []byte(`[{"type":"text","text":"Please optimize SQLite queries and JSON normalization across the harness."}]`)
	asstRaw := []byte(`[{"type":"text","text":"I will inspect the query plans first."},{"type":"tool_use","id":"toolu_1","name":"bash","input":{"command":"go test ./..."}}]`)
	resRaw := []byte(`[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"ok line 1\n"},{"type":"text","text":"ok line 2\n"},{"type":"text","text":"ok line 3\n"},{"type":"text","text":"ok line 4\n"}],"is_error":false}]`)

	const totalMsgs = 200
	for i := 0; i < totalMsgs; i++ {
		switch i % 3 {
		case 0:
			if _, err := db.AppendMessage(ctx, orch.ID, "user", userRaw); err != nil {
				b.Fatal(err)
			}
		case 1:
			if _, err := db.AppendMessage(ctx, orch.ID, "assistant", asstRaw); err != nil {
				b.Fatal(err)
			}
		case 2:
			m, err := db.AppendMessage(ctx, orch.ID, "user", resRaw)
			if err != nil {
				b.Fatal(err)
			}
			if err := db.SetToolDurations(ctx, m.ID, ToolDurations{"toolu_1": 125}); err != nil {
				b.Fatal(err)
			}
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		msgs, err := db.Messages(ctx, orch.ID)
		if err != nil || len(msgs) != totalMsgs {
			b.Fatalf("Messages: len=%d err=%v", len(msgs), err)
		}
		benchSinkInt = len(msgs)
	}
}

func BenchmarkAppendMessage(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "append",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}
	orch, err := db.Orchestrator(ctx)
	if err != nil {
		b.Fatal(err)
	}
	payload, _ := json.Marshal([]map[string]any{
		{"type": "text", "text": "Checking budget status and deployment readiness for service alpha."},
	})

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m, err := db.AppendMessageCommand(ctx, orch.ID, "user", payload, "")
		if err != nil || m.ID == 0 {
			b.Fatalf("AppendMessageCommand: id=%d err=%v", m.ID, err)
		}
		benchSinkInt = int(m.ID)
	}
}

func BenchmarkListSessions(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "sessions",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}

	const numSessions = 30
	for i := 0; i < numSessions; i++ {
		var sid, rootID string
		if i == 0 {
			sid, err = db.DefaultSessionID(ctx)
			if err != nil {
				b.Fatal(err)
			}
			root, err := db.RootAgent(ctx, sid)
			if err != nil {
				b.Fatal(err)
			}
			rootID = root.ID
		} else {
			info, _, err := db.CreateMainSession(ctx, NewMainSession{Title: fmt.Sprintf("Session %d", i)})
			if err != nil {
				b.Fatal(err)
			}
			sid, rootID = info.ID, info.RootAgentID
		}
		for j := 0; j < 8; j++ {
			m, err := db.AppendMessage(ctx, rootID, "user", []byte(`[{"type":"text","text":"hello world"}]`))
			if err != nil {
				b.Fatal(err)
			}
			status := ExchangeCompleted
			if j == 7 && i%5 == 0 {
				status = ExchangeFailed
			}
			if _, _, err := db.RecordExchange(ctx, Exchange{
				TurnID:    m.ID,
				Request:   "hello world",
				Answer:    "done",
				Status:    status,
				StartedAt: Now(),
				Model:     "claude-sonnet-4-5",
			}, SessionGap); err != nil {
				b.Fatal(err)
			}
		}
		for k := 0; k < 2; k++ {
			child, err := db.CreateAgent(ctx, NewAgent{
				ParentID:  &rootID,
				Depth:     1,
				Role:      "worker",
				Title:     fmt.Sprintf("w-%d-%d", i, k),
				Task:      "work",
				Model:     "claude-haiku-4-5",
				Status:    StatusCompleted,
				SessionID: sid,
			})
			if err != nil {
				b.Fatal(err)
			}
			if _, err := db.CreateAgentSession(ctx, child, sid, 0); err != nil {
				b.Fatal(err)
			}
		}
		if i%3 == 0 {
			if _, err := db.EnqueueIn(ctx, sid, "follow-up", "", nil, WaitingTurn); err != nil {
				b.Fatal(err)
			}
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		list, err := db.ListSessions(ctx, SessionFilter{Kind: KindMain, Limit: 50})
		if err != nil || len(list) != numSessions {
			b.Fatalf("ListSessions: len=%d err=%v", len(list), err)
		}
		benchSinkInt = len(list)
	}
}

func BenchmarkAgentsAndRoots(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "agents",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}
	var rootIDs []string
	defRoot, _ := db.Orchestrator(ctx)
	rootIDs = append(rootIDs, defRoot.ID)
	for i := 0; i < 9; i++ {
		info, _, err := db.CreateMainSession(ctx, NewMainSession{Title: fmt.Sprintf("Root %d", i)})
		if err != nil {
			b.Fatal(err)
		}
		rootIDs = append(rootIDs, info.RootAgentID)
	}
	for _, rid := range rootIDs {
		for u := 0; u < 10; u++ {
			if _, err := db.RecordUsage(ctx, UsageRecord{
				AgentID:      rid,
				Model:        "balanced",
				Source:       SourceAPI,
				InputTokens:  1000,
				OutputTokens: 200,
				ServedModel:  "claude-sonnet-4-5",
				Tier:         "balanced",
			}); err != nil {
				b.Fatal(err)
			}
		}
		child, err := db.CreateAgent(ctx, NewAgent{
			ParentID: &rid,
			Depth:    1,
			Role:     "worker",
			Title:    "sub",
			Task:     "task",
			Model:    "fast",
			Status:   StatusCompleted,
		})
		if err != nil {
			b.Fatal(err)
		}
		for u := 0; u < 5; u++ {
			if _, err := db.RecordUsage(ctx, UsageRecord{
				AgentID:      child.ID,
				Model:        "fast",
				Source:       SourceAPI,
				InputTokens:  500,
				OutputTokens: 100,
				ServedModel:  "claude-haiku-4-5",
				Tier:         "fast",
			}); err != nil {
				b.Fatal(err)
			}
		}
	}

	b.Run("Agents", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			list, err := db.Agents(ctx)
			if err != nil || len(list) != 20 {
				b.Fatalf("Agents: len=%d err=%v", len(list), err)
			}
			benchSinkInt = len(list)
		}
	})

	b.Run("Roots", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			list, err := db.Roots(ctx)
			if err != nil || len(list) != 10 {
				b.Fatalf("Roots: len=%d err=%v", len(list), err)
			}
			benchSinkInt = len(list)
		}
	})
}

func BenchmarkSearchAndUsage(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "search-usage",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}
	orch, _ := db.Orchestrator(ctx)
	for i := 0; i < 150; i++ {
		text := fmt.Sprintf("Iteration %d checking general compiler warnings and test output.", i)
		if i%10 == 0 {
			text = fmt.Sprintf("Iteration %d deployment budget limits verified for production release.", i)
		}
		raw, _ := json.Marshal([]map[string]any{{"type": "text", "text": text}})
		if _, err := db.AppendMessage(ctx, orch.ID, "user", raw); err != nil {
			b.Fatal(err)
		}
		if _, err := db.RecordUsage(ctx, UsageRecord{
			AgentID:      orch.ID,
			Model:        "claude-sonnet-4-5",
			Source:       SourceAPI,
			InputTokens:  500,
			OutputTokens: 100,
			CreatedAt:    Stamp(time.Now().Add(-time.Duration(i) * time.Hour)),
		}); err != nil {
			b.Fatal(err)
		}
	}

	b.Run("Search", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			hits, err := db.Search(ctx, SearchQuery{Text: "budget deployment", Kinds: []string{DocMessage}, Limit: MaxHits})
			if err != nil || len(hits) == 0 {
				b.Fatalf("Search: len=%d err=%v", len(hits), err)
			}
			benchSinkInt = len(hits)
		}
	})

	b.Run("UsageRows", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rows, err := db.UsageRows(ctx, "2000-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", GroupDay)
			if err != nil || len(rows) == 0 {
				b.Fatalf("UsageRows: len=%d err=%v", len(rows), err)
			}
			benchSinkInt = len(rows)
		}
	})
}

func TestHotQueryPlans(t *testing.T) {
	if !testing.Verbose() {
		return
	}
	ctx := context.Background()
	s := newStore(t)
	db := create(t, s, "plans")
	orch, _ := db.Orchestrator(ctx)
	sid, _ := db.DefaultSessionID(ctx)
	for i := 0; i < 20; i++ {
		m, _ := db.AppendMessage(ctx, orch.ID, "user", []byte(`[{"type":"text","text":"budget query plan check"}]`))
		_, _, _ = db.RecordExchange(ctx, Exchange{TurnID: m.ID, Request: "budget", Answer: "ok", Status: ExchangeCompleted, StartedAt: Now(), Model: "m"}, SessionGap)
		_, _ = db.RecordUsage(ctx, UsageRecord{AgentID: orch.ID, Model: "m", Source: SourceAPI, InputTokens: 10, OutputTokens: 5, ServedModel: "m"})
	}
	queries := []struct {
		name string
		sql  string
		args []any
	}{
		{"Agents", agentSelect + ` WHERE a.rewound_at IS NULL ORDER BY a.rowid`, nil},
		{"Roots", agentSelect + ` WHERE a.parent_id IS NULL AND a.rewound_at IS NULL ORDER BY a.rowid`, nil},
		{"ListSessions", infoSelect + ` WHERE s.kind = 'main' AND s.archived = 0 ORDER BY s.started_at DESC, s.rowid DESC LIMIT 50`, nil},
		{"Messages", `SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms FROM messages WHERE agent_id = ? AND rewound_at IS NULL ORDER BY id`, []any{orch.ID}},
		{"LiveMessages", `SELECT id, role, content_json, created_at, stopped, command, session_id, tool_ms FROM messages WHERE agent_id = ? AND id > ? AND session_id = ? AND rewound_at IS NULL ORDER BY id`, []any{orch.ID, int64(0), sid}},
		{"UsageRows", `SELECT substr(u.created_at, 1, 10), substr(u.created_at, 1, 10), COALESCE(NULLIF(u.served_model, ''), u.model), u.source, u.cost_usd IS NOT NULL, u.cost_estimated, u.flat_rate, SUM(u.input_tokens), SUM(u.output_tokens), SUM(u.cache_read_tokens), SUM(u.cache_write_tokens), COUNT(*), COALESCE(SUM(u.cost_usd), 0), MAX(u.tokens_estimated) FROM usage u LEFT JOIN agents a ON a.id = u.agent_id WHERE u.created_at >= ? AND u.created_at < ? GROUP BY 1, 2, 3, 4, 5, 6, 7`, []any{"2000-01-01", "2099-01-01"}},
		{"Search", `SELECT d.id, d.kind, d.ref, d.title, d.body, d.date, d.superseded, d.message_id, d.task_id FROM search_u JOIN search_docs d ON d.id = search_u.rowid WHERE search_u MATCH ? AND d.kind IN (?) ORDER BY search_u.rank LIMIT 50`, []any{`"budget"`, DocMessage}},
	}
	for _, q := range queries {
		plan := explain(t, db, q.sql, q.args...)
		t.Logf("=== EXPLAIN %s ===\n%s", q.name, strings.TrimSpace(plan))
	}
}

func BenchmarkLiveMessages(b *testing.B) {
	ctx := context.Background()
	s, err := Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = s.Close() })

	db, err := s.Create(ctx, NewProject{
		Name:              "live-msgs",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	})
	if err != nil {
		b.Fatal(err)
	}
	orch, err := db.Orchestrator(ctx)
	if err != nil {
		b.Fatal(err)
	}
	payload := []byte(`[{"type":"text","text":"Working through conversation history and compaction boundaries."}]`)
	for i := 0; i < 120; i++ {
		if _, err := db.AppendMessage(ctx, orch.ID, "user", payload); err != nil {
			b.Fatal(err)
		}
		if i == 30 || i == 60 {
			if _, err := db.AddClear(ctx, orch.ID, fmt.Sprintf("conv_%d", i), "summary", "model", "earlier"); err != nil {
				b.Fatal(err)
			}
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		msgs, err := db.LiveMessages(ctx, orch.ID)
		if err != nil || len(msgs) == 0 {
			b.Fatalf("LiveMessages: len=%d err=%v", len(msgs), err)
		}
		benchSinkInt = len(msgs)
	}
}

func openBenchDBWithPragmas(ctx context.Context, dir, extra string) (*DB, error) {
	path := filepath.Join(dir, "project.sqlite")
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	uriPath := filepath.ToSlash(abs)
	if !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{
		Scheme:   "file",
		Path:     uriPath,
		RawQuery: "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(1)" + extra,
	}
	sdb, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	sdb.SetMaxOpenConns(1)
	if err := sdb.Ping(); err != nil {
		_ = sdb.Close()
		return nil, err
	}
	db := &DB{id: "prj_bench", sql: sdb, dir: dir}
	if err := db.migrate(ctx); err != nil {
		_ = sdb.Close()
		return nil, err
	}
	if err := db.init(ctx, NewProject{
		Name:              "pragma-bench",
		ModelsJSON:        `{}`,
		MaxDepth:          3,
		OrchestratorModel: "claude-sonnet-4-5",
	}); err != nil {
		_ = sdb.Close()
		return nil, err
	}
	return db, nil
}

func BenchmarkSQLitePragmas(b *testing.B) {
	ctx := context.Background()
	configs := []struct {
		name  string
		extra string
	}{
		{"default", ""},
		{"cache16m", "&_pragma=cache_size(-16000)"},
		{"temp_mem", "&_pragma=temp_store(MEMORY)"},
		{"cache16m_temp_mem", "&_pragma=cache_size(-16000)&_pragma=temp_store(MEMORY)"},
		{"cache16m_temp_mem_mmap64m", "&_pragma=cache_size(-16000)&_pragma=temp_store(MEMORY)&_pragma=mmap_size(67108864)"},
	}
	bigText := strings.Repeat("Large context message payload for SQLite page cache pressure. ", 45)
	rawBytes, _ := json.Marshal([]map[string]any{{"type": "text", "text": bigText}})
	rawStr := string(rawBytes)
	for _, tc := range configs {
		b.Run(tc.name, func(b *testing.B) {
			db, err := openBenchDBWithPragmas(ctx, b.TempDir(), tc.extra)
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = db.sql.Close() })
			orch, _ := db.Orchestrator(ctx)
			sid, _ := db.DefaultSessionID(ctx)
			tx, err := db.sql.BeginTx(ctx, nil)
			if err != nil {
				b.Fatal(err)
			}
			now := Now()
			for i := 0; i < 1500; i++ {
				res, err := tx.ExecContext(ctx,
					`INSERT INTO messages (agent_id, role, content_json, created_at, command, session_id) VALUES (?, 'user', ?, ?, '', ?)`,
					orch.ID, rawStr, now, sid)
				if err != nil {
					_ = tx.Rollback()
					b.Fatal(err)
				}
				mid, _ := res.LastInsertId()
				if i%30 == 0 {
					if _, err := tx.ExecContext(ctx,
						`INSERT INTO exchanges (id, session_id, turn_id, message_id, request, answer, answer_truncated, status, started_at, duration_ms, model, files_json, agents_json, input_tokens, output_tokens, cost_usd, task_id, removed, interrupted, error_json)
						 VALUES (?, ?, ?, 0, 'req', 'ans', 0, 'completed', ?, 10, 'm', '[]', '[]', 100, 50, 0.01, '', 0, 0, '')`,
						NewID("exc"), sid, mid, now); err != nil {
						_ = tx.Rollback()
						b.Fatal(err)
					}
				}
				if _, err := tx.ExecContext(ctx,
					`INSERT INTO usage (agent_id, model, source, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, 'm', 'api', 100, 50, 0.01, ?)`,
					orch.ID, Stamp(time.Now().Add(-time.Duration(i)*time.Minute))); err != nil {
					_ = tx.Rollback()
					b.Fatal(err)
				}
			}
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}

			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := db.UsageRows(ctx, "2000-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", GroupDay); err != nil {
					b.Fatal(err)
				}
				if list, err := db.ListSessions(ctx, SessionFilter{Kind: KindMain, Limit: 50}); err != nil || len(list) == 0 {
					b.Fatalf("ListSessions: len=%d err=%v", len(list), err)
				}
				if msgs, err := db.Messages(ctx, orch.ID); err != nil || len(msgs) != 1500 {
					b.Fatalf("Messages: len=%d err=%v", len(msgs), err)
				}
			}
		})
	}
}
