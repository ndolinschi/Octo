package project

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/projcfg"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

var benchProjectSink int

func setupBenchService(b *testing.B, nProjects int, msgsPerProject int) (*Service, []string) {
	b.Helper()
	ctx := context.Background()
	store, err := projectstore.Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{})
	b.Cleanup(func() { _ = orch.Shutdown(context.Background()) })

	svc := NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 3})

	pids := make([]string, nProjects)
	for i := 0; i < nProjects; i++ {
		f1, f2 := b.TempDir(), b.TempDir()
		name := fmt.Sprintf("Project %02d", i)
		desc := "Benchmark project with realistic sessions, agents, and usage"
		cmds := []projcfg.Command{
			{Name: "Test", Command: "go test ./...", Pinned: true},
			{Name: "Build", Command: "go build ./..."},
		}
		rev := projcfg.DefaultReview()
		folders := []FolderInput{
			{Label: "app", Path: f1},
			{Label: "docs", Path: f2},
		}
		p, err := svc.Create(ctx, Input{
			Name:        &name,
			Description: &desc,
			Folders:     &folders,
			Commands:    &cmds,
			Review:      &rev,
		})
		if err != nil {
			b.Fatal(err)
		}
		pids[i] = p.ID

		db, err := store.Get(ctx, p.ID)
		if err != nil {
			b.Fatal(err)
		}

		// Seed 5 main sessions with exchanges, child agent sessions, and usage rows.
		for sIdx := 0; sIdx < 5; sIdx++ {
			var sid, rootID string
			if sIdx == 0 {
				sid, err = db.DefaultSessionID(ctx)
				if err != nil {
					b.Fatal(err)
				}
				rootID = p.OrchestratorAgentID
			} else {
				info, _, err := db.CreateMainSession(ctx, projectstore.NewMainSession{
					Title: fmt.Sprintf("Session %d", sIdx),
				})
				if err != nil {
					b.Fatal(err)
				}
				sid, rootID = info.ID, info.RootAgentID
			}
			for ex := 0; ex < 4; ex++ {
				text := fmt.Sprintf("Project %d session %d request %d", i, sIdx, ex)
				if ex == 0 && sIdx == 0 {
					text = fmt.Sprintf("Verify deployment budget targets for project %d", i)
				}
				raw, _ := json.Marshal([]map[string]any{{"type": "text", "text": text}})
				m, err := db.AppendMessage(ctx, rootID, "user", raw)
				if err != nil {
					b.Fatal(err)
				}
				if _, _, err := db.RecordExchange(ctx, projectstore.Exchange{
					TurnID:    m.ID,
					Request:   text,
					Answer:    "All verified.",
					Status:    projectstore.ExchangeCompleted,
					StartedAt: projectstore.Now(),
					Model:     "claude-sonnet-4-5",
				}, projectstore.SessionGap); err != nil {
					b.Fatal(err)
				}
			}
			child, err := db.CreateAgent(ctx, projectstore.NewAgent{
				ParentID:  &rootID,
				Depth:     1,
				Role:      "worker",
				Title:     fmt.Sprintf("worker-%d", sIdx),
				Task:      "check",
				Model:     "claude-haiku-4-5",
				Status:    projectstore.StatusCompleted,
				SessionID: sid,
			})
			if err != nil {
				b.Fatal(err)
			}
			if _, err := db.CreateAgentSession(ctx, child, sid, 0); err != nil {
				b.Fatal(err)
			}
			for u := 0; u < 2; u++ {
				cost := 0.01
				if _, err := db.RecordUsage(ctx, projectstore.UsageRecord{
					AgentID:      rootID,
					Model:        "claude-sonnet-4-5",
					Source:       projectstore.SourceAPI,
					InputTokens:  500,
					OutputTokens: 100,
					CostUSD:      &cost,
					ServedModel:  "claude-sonnet-4-5",
					Tier:         "balanced",
				}); err != nil {
					b.Fatal(err)
				}
			}
		}

		// Optional extra messages for search benchmarks.
		if msgsPerProject > 0 {
			child, err := db.CreateAgent(ctx, projectstore.NewAgent{
				ParentID: &p.OrchestratorAgentID,
				Depth:    1,
				Role:     "worker",
				Title:    "search-noise",
				Task:     "subagent task",
				Model:    "claude-haiku-4-5",
				Status:   projectstore.StatusCompleted,
			})
			if err != nil {
				b.Fatal(err)
			}
			for mIdx := 0; mIdx < msgsPerProject; mIdx++ {
				aid := p.OrchestratorAgentID
				text := fmt.Sprintf("Routine log check %d for project %d", mIdx, i)
				if mIdx%5 == 0 {
					text = fmt.Sprintf("Deployment budget check %d for project %d", mIdx, i)
				}
				if mIdx%3 == 1 {
					aid = child.ID
				}
				raw, _ := json.Marshal([]map[string]any{{"type": "text", "text": text}})
				if _, err := db.AppendMessage(ctx, aid, "user", raw); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
	return svc, pids
}

func BenchmarkServiceList(b *testing.B) {
	ctx := context.Background()
	for _, n := range []int{10, 20} {
		b.Run(fmt.Sprintf("projects=%d", n), func(b *testing.B) {
			svc, _ := setupBenchService(b, n, 0)
			// Warm caches once before timing.
			if list, err := svc.List(ctx); err != nil || len(list) != n {
				b.Fatalf("warmup List: len=%d err=%v", len(list), err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				list, err := svc.List(ctx)
				if err != nil || len(list) != n || list[0].Sessions.Total != 5 || list[0].AgentCount == 0 {
					b.Fatalf("List: len=%d err=%v first=%+v", len(list), err, list)
				}
				benchProjectSink = len(list)
			}
		})
	}
}

func BenchmarkGetProject(b *testing.B) {
	ctx := context.Background()
	svc, pids := setupBenchService(b, 1, 0)
	pid := pids[0]
	if _, err := svc.Get(ctx, pid); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p, err := svc.Get(ctx, pid)
		if err != nil || p.ID != pid || p.Sessions.Total != 5 {
			b.Fatalf("Get: id=%q err=%v", p.ID, err)
		}
		benchProjectSink = p.AgentCount
	}
}

func BenchmarkSearchRequests(b *testing.B) {
	ctx := context.Background()
	svc, _ := setupBenchService(b, 15, 25)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hits, err := svc.SearchRequests(ctx, "deployment budget", 20)
		if err != nil || len(hits) == 0 {
			b.Fatalf("SearchRequests: len=%d err=%v", len(hits), err)
		}
		benchProjectSink = len(hits)
	}
}

func BenchmarkServiceTranscriptLegacy(b *testing.B) {
	ctx := context.Background()
	svc, pids := setupBenchService(b, 1, 50)
	pid := pids[0]
	p, err := svc.Get(ctx, pid)
	if err != nil {
		b.Fatal(err)
	}
	aid := p.OrchestratorAgentID
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		msgs, err := svc.Messages(ctx, pid, aid)
		if err != nil {
			b.Fatal(err)
		}
		marks, err := svc.Compactions(ctx, pid, aid)
		if err != nil {
			b.Fatal(err)
		}
		convs, err := svc.Conversations(ctx, pid, aid)
		if err != nil {
			b.Fatal(err)
		}
		benchProjectSink = len(msgs) + len(marks) + len(convs)
	}
}

func BenchmarkServiceTranscript(b *testing.B) {
	ctx := context.Background()
	svc, pids := setupBenchService(b, 1, 50)
	pid := pids[0]
	p, err := svc.Get(ctx, pid)
	if err != nil {
		b.Fatal(err)
	}
	aid := p.OrchestratorAgentID
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		tr, err := svc.Transcript(ctx, pid, aid)
		if err != nil {
			b.Fatal(err)
		}
		benchProjectSink = len(tr.Messages) + len(tr.Compactions) + len(tr.Conversations)
	}
}

func BenchmarkListSessions50(b *testing.B) {
	ctx := context.Background()
	svc, pids := setupBenchService(b, 1, 0)
	pid := pids[0]
	db, err := svc.store.Get(ctx, pid)
	if err != nil {
		b.Fatal(err)
	}
	// Seed 45 additional main sessions (50 total) + notes so any N+1 shows clearly.
	for i := 0; i < 10; i++ {
		if _, err := db.CreateNote(ctx, fmt.Sprintf("note-%d", i), "Detailed markdown note body for benchmark testing.", "user"); err != nil {
			b.Fatal(err)
		}
	}
	for sIdx := 5; sIdx < 50; sIdx++ {
		if _, _, err := db.CreateMainSession(ctx, projectstore.NewMainSession{
			Title: fmt.Sprintf("Session %02d", sIdx),
		}); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		views, err := svc.ListSessions(ctx, pid, SessionQuery{Kind: projectstore.KindMain, Limit: "50"})
		if err != nil || len(views) != 50 {
			b.Fatalf("ListSessions: len=%d err=%v", len(views), err)
		}
		benchProjectSink = len(views)
	}
}
