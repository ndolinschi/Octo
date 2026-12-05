package project

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/projcfg"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func newTestService(t *testing.T, dir string) (*projectstore.Store, *orchestrator.Orchestrator, *Service) {
	t.Helper()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
	})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 3})
	return store, orch, svc
}

func TestListSummaryMatchesGetSummary(t *testing.T) {
	ctx := context.Background()
	store, _, svc := newTestService(t, t.TempDir())

	// 1. Healthy project with multiple main sessions (completed, failed, stopped, queued, paused, archived),
	// child agents, usage, commands, and two existing folders.
	n1, d1 := "alpha", "first project"
	f1a, f1b := t.TempDir(), t.TempDir()
	cmds := []projcfg.Command{{Name: "test", Command: "go test ./...", Pinned: true}}
	rev := projcfg.DefaultReview()
	p1, err := svc.Create(ctx, Input{
		Name:        &n1,
		Description: &d1,
		Folders:     &[]FolderInput{{Label: "a", Path: f1a}, {Label: "b", Path: f1b}},
		Commands:    &cmds,
		Review:      &rev,
	})
	if err != nil {
		t.Fatal(err)
	}
	db1, err := store.Get(ctx, p1.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Default session: failed last exchange + unpaused queued item -> queued.
	m1, err := db1.AppendMessage(ctx, p1.OrchestratorAgentID, "user", []byte(`[{"type":"text","text":"q1"}]`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db1.RecordExchange(ctx, projectstore.Exchange{
		TurnID: m1.ID, Request: "q1", Status: projectstore.ExchangeFailed, StartedAt: projectstore.Now(), Model: "m",
	}, projectstore.SessionGap); err != nil {
		t.Fatal(err)
	}
	defSID, _ := db1.DefaultSessionID(ctx)
	if _, err := db1.EnqueueIn(ctx, defSID, "next", "", nil, projectstore.WaitingTurn); err != nil {
		t.Fatal(err)
	}
	// Session 2: failed exchange, paused queue -> counted as failed.
	s2, _, err := db1.CreateMainSession(ctx, projectstore.NewMainSession{Title: "s2"})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := db1.AppendMessage(ctx, s2.RootAgentID, "user", []byte(`[{"type":"text","text":"q2"}]`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db1.RecordExchange(ctx, projectstore.Exchange{
		TurnID: m2.ID, Request: "q2", Status: projectstore.ExchangeFailed, StartedAt: projectstore.Now(), Model: "m",
	}, projectstore.SessionGap); err != nil {
		t.Fatal(err)
	}
	if _, err := db1.EnqueueIn(ctx, s2.ID, "paused-q", "", nil, projectstore.WaitingTurn); err != nil {
		t.Fatal(err)
	}
	if err := db1.SetSessionQueuePaused(ctx, s2.ID, true); err != nil {
		t.Fatal(err)
	}
	// Session 3: stopped exchange.
	s3, _, err := db1.CreateMainSession(ctx, projectstore.NewMainSession{Title: "s3"})
	if err != nil {
		t.Fatal(err)
	}
	m3, err := db1.AppendMessage(ctx, s3.RootAgentID, "user", []byte(`[{"type":"text","text":"q3"}]`))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := db1.RecordExchange(ctx, projectstore.Exchange{
		TurnID: m3.ID, Request: "q3", Status: projectstore.ExchangeStopped, StartedAt: projectstore.Now(), Model: "m",
	}, projectstore.SessionGap); err != nil {
		t.Fatal(err)
	}
	// Session 4: archived session -> must be excluded from SessionsSummary.
	s4, _, err := db1.CreateMainSession(ctx, projectstore.NewMainSession{Title: "s4-archived"})
	if err != nil {
		t.Fatal(err)
	}
	arch := true
	if _, err := db1.PatchSession(ctx, s4.ID, nil, &arch); err != nil {
		t.Fatal(err)
	}
	// Child agent + rewound agent (rewound excluded from AgentCount).
	child, err := db1.CreateAgent(ctx, projectstore.NewAgent{
		ParentID: &p1.OrchestratorAgentID, Depth: 1, Role: "worker", Title: "w", Model: "m", Status: projectstore.StatusCompleted, SessionID: defSID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db1.CreateAgentSession(ctx, child, defSID, m1.ID); err != nil {
		t.Fatal(err)
	}
	rewound, err := db1.CreateAgent(ctx, projectstore.NewAgent{
		ParentID: &p1.OrchestratorAgentID, Depth: 1, Role: "worker", Title: "rw", Model: "m", Status: projectstore.StatusCompleted, SessionID: defSID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db1.Exec_(ctx, `UPDATE agents SET rewound_at = ? WHERE id = ?`, projectstore.Now(), rewound.ID); err != nil {
		t.Fatal(err)
	}
	cost := 0.42
	if _, err := db1.RecordUsage(ctx, projectstore.UsageRecord{
		AgentID: p1.OrchestratorAgentID, Model: "m", Source: projectstore.SourceAPI, InputTokens: 10, OutputTokens: 5, CostUSD: &cost,
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Project with warning-only error on root (Attention must stay "none").
	n2 := "warning-only"
	p2, err := svc.Create(ctx, Input{Name: &n2})
	if err != nil {
		t.Fatal(err)
	}
	db2, _ := store.Get(ctx, p2.ID)
	warnErr := "warning: quota low"
	if _, err := db2.UpdateAgent(ctx, p2.OrchestratorAgentID, projectstore.AgentPatch{Error: &warnErr}); err != nil {
		t.Fatal(err)
	}

	// 3. Project with failed root and missing folder.
	n3 := "failed-missing"
	missingDir := filepath.Join(t.TempDir(), "will-remove")
	if err := os.MkdirAll(missingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p3, err := svc.Create(ctx, Input{Name: &n3, Folders: &[]FolderInput{{Label: "gone", Path: missingDir}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(missingDir); err != nil {
		t.Fatal(err)
	}
	db3, _ := store.Get(ctx, p3.ID)
	failedStatus := projectstore.StatusFailed
	boom := "upstream error"
	if _, err := db3.UpdateAgent(ctx, p3.OrchestratorAgentID, projectstore.AgentPatch{Status: &failedStatus, Error: &boom}); err != nil {
		t.Fatal(err)
	}

	// 4. Project with running root.
	n4 := "running"
	p4, err := svc.Create(ctx, Input{Name: &n4})
	if err != nil {
		t.Fatal(err)
	}
	db4, _ := store.Get(ctx, p4.ID)
	runningStatus := projectstore.StatusRunning
	if _, err := db4.UpdateAgent(ctx, p4.OrchestratorAgentID, projectstore.AgentPatch{Status: &runningStatus}); err != nil {
		t.Fatal(err)
	}

	list, err := svc.List(ctx)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list) != 4 {
		t.Fatalf("List len = %d, want 4", len(list))
	}
	for _, got := range list {
		full, err := svc.Get(ctx, got.ID)
		if err != nil {
			t.Fatalf("Get(%s): %v", got.ID, err)
		}
		if !reflect.DeepEqual(got, full.Summary) {
			t.Fatalf("Summary mismatch for %s (%s):\nlist = %+v\nget  = %+v", got.ID, got.Name, got, full.Summary)
		}
	}
	// Verify descending UpdatedAt sort order.
	for i := 1; i < len(list); i++ {
		if list[i-1].UpdatedAt < list[i].UpdatedAt {
			t.Fatalf("not sorted descending by UpdatedAt: [%d]=%s < [%d]=%s", i-1, list[i-1].UpdatedAt, i, list[i].UpdatedAt)
		}
	}
}

type fakeLiveTurns struct {
	Turns
	SessionTurns
	activeProj   map[string]bool
	activeSess   map[string]bool
	approvalsMap map[string][]approval.Approval
	inputsMap    map[string][]inputs.Input
}

func (f *fakeLiveTurns) Active(pid string) bool                   { return f.activeProj[pid] }
func (f *fakeLiveTurns) ActiveSession(pid, sid string) bool       { return f.activeSess[pid+"/"+sid] }
func (f *fakeLiveTurns) Approvals(pid string) []approval.Approval { return f.approvalsMap[pid] }
func (f *fakeLiveTurns) Inputs(pid string) []inputs.Input         { return f.inputsMap[pid] }
func (f *fakeLiveTurns) Attention(pid string) (int, int) {
	return len(f.approvalsMap[pid]), len(f.inputsMap[pid])
}
func (f *fakeLiveTurns) SessionView(ctx context.Context, db *projectstore.DB, info projectstore.SessionInfo) orchestrator.SessionView {
	v := f.Turns.SessionView(ctx, db, info)
	if info.Kind == projectstore.KindMain {
		var a, in int
		for _, ap := range f.approvalsMap[db.ID()] {
			if ap.SessionID == info.ID {
				a++
			}
		}
		for _, ip := range f.inputsMap[db.ID()] {
			if ip.SessionID == info.ID {
				in++
			}
		}
		v.PendingApprovals, v.PendingInputs = a, in
		v.NeedsYou = a+in > 0
		switch {
		case f.activeSess[db.ID()+"/"+info.ID]:
			v.State = projectstore.SessionWorking
			if v.NeedsYou {
				v.State = projectstore.SessionWaiting
			}
		case info.Queued > 0 && !info.QueuePaused:
			v.State = projectstore.SessionQueued
		}
	}
	return v
}

func TestListSummaryLiveAttentionAndActiveSessions(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store, err := projectstore.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })

	ft := &fakeLiveTurns{
		Turns:        orch,
		SessionTurns: orch,
		activeProj:   map[string]bool{},
		activeSess:   map[string]bool{},
		approvalsMap: map[string][]approval.Approval{},
		inputsMap:    map[string][]inputs.Input{},
	}
	svc := NewService(store, hub, ft, Defaults{Models: config.BuiltinModels(), MaxDepth: 3})

	n := "live"
	p, err := svc.Create(ctx, Input{Name: &n})
	if err != nil {
		t.Fatal(err)
	}
	db, _ := store.Get(ctx, p.ID)
	s1, _ := db.DefaultSessionID(ctx)
	s2, _, err := db.CreateMainSession(ctx, projectstore.NewMainSession{Title: "second"})
	if err != nil {
		t.Fatal(err)
	}
	// s2 has a failed exchange AND a queued message, but when active it must count as Running (not Queued or Failed).
	m2, _ := db.AppendMessage(ctx, s2.RootAgentID, "user", []byte(`[{"type":"text","text":"hi"}]`))
	_, _, _ = db.RecordExchange(ctx, projectstore.Exchange{
		TurnID: m2.ID, Request: "hi", Status: projectstore.ExchangeFailed, StartedAt: projectstore.Now(), Model: "m",
	}, projectstore.SessionGap)
	_, _ = db.EnqueueIn(ctx, s2.ID, "queued", "", nil, projectstore.WaitingTurn)

	ft.activeProj[p.ID] = true
	ft.activeSess[p.ID+"/"+s2.ID] = true
	ft.approvalsMap[p.ID] = []approval.Approval{{ID: "ap_1", SessionID: s1}}
	ft.inputsMap[p.ID] = []inputs.Input{{ID: "in_1", SessionID: s2.ID}}

	list, err := svc.List(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("List = %+v, %v", list, err)
	}
	full, err := svc.Get(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(list[0], full.Summary) {
		t.Fatalf("live Summary mismatch:\nlist = %+v\nget  = %+v", list[0], full.Summary)
	}
	if list[0].Status != "running" || !list[0].NeedsYou || list[0].Attention != "needs_you" ||
		list[0].Sessions.Running != 1 || list[0].Sessions.Queued != 0 || list[0].Sessions.NeedsYou != 2 {
		t.Fatalf("unexpected live summary values: %+v", list[0])
	}
}

func TestListIncludesUnavailableProjectAndDeterministicOrder(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, _, svc := newTestService(t, dataDir)

	var pids []string
	for i := 0; i < 6; i++ {
		n := string(rune('a' + i))
		p, err := svc.Create(ctx, Input{Name: &n})
		if err != nil {
			t.Fatal(err)
		}
		pids = append(pids, p.ID)
		// Force identical UpdatedAt on two projects to verify stable tie-breaking.
		if i == 2 || i == 3 {
			db, _ := store.Get(ctx, p.ID)
			_ = db.Exec_(ctx, `UPDATE project SET updated_at = '2026-12-05T10:00:00.000Z' WHERE id = 1`)
		}
		time.Sleep(time.Millisecond)
	}
	_ = store.Close()

	// Corrupt pids[1] on disk.
	badPath := filepath.Join(dataDir, "projects", pids[1], "project.sqlite")
	if err := os.WriteFile(badPath, []byte("corrupted"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, _, svc2 := newTestService(t, dataDir)
	list1, err := svc2.List(ctx)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	list2, err := svc2.List(ctx)
	if err != nil {
		t.Fatalf("List 2: %v", err)
	}
	if !reflect.DeepEqual(list1, list2) {
		t.Fatalf("non-deterministic List ordering:\n1=%+v\n2=%+v", list1, list2)
	}
	idx := slices.IndexFunc(list1, func(s Summary) bool { return s.ID == pids[1] })
	if idx < 0 || list1[idx].Status != "unavailable" || list1[idx].Attention != "failed" || list1[idx].Error == nil {
		t.Fatalf("corrupt project summary = %+v", list1)
	}
}

func TestSearchRequestsFiltersSubagentsAndOrdersDeterministically(t *testing.T) {
	ctx := context.Background()
	store, _, svc := newTestService(t, t.TempDir())

	for i := 0; i < 4; i++ {
		n := "p-" + string(rune('a'+i))
		p, err := svc.Create(ctx, Input{Name: &n})
		if err != nil {
			t.Fatal(err)
		}
		db, _ := store.Get(ctx, p.ID)
		rootRaw, _ := json.Marshal([]map[string]any{{"type": "text", "text": "Review deployment budget plan"}})
		if _, err := db.AppendMessage(ctx, p.OrchestratorAgentID, "user", rootRaw); err != nil {
			t.Fatal(err)
		}
		if _, err := db.AppendMessage(ctx, p.OrchestratorAgentID, "assistant", rootRaw); err != nil {
			t.Fatal(err)
		}
		child, err := db.CreateAgent(ctx, projectstore.NewAgent{
			ParentID: &p.OrchestratorAgentID, Depth: 1, Role: "worker", Title: "sub", Model: "m", Status: projectstore.StatusCompleted,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.AppendMessage(ctx, child.ID, "user", rootRaw); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
	}

	hits1, err := svc.SearchRequests(ctx, "deployment budget", 20)
	if err != nil {
		t.Fatalf("SearchRequests: %v", err)
	}
	hits2, err := svc.SearchRequests(ctx, "deployment budget", 20)
	if err != nil {
		t.Fatalf("SearchRequests 2: %v", err)
	}
	if len(hits1) != 4 {
		t.Fatalf("got %d hits, want 4 (only root user messages): %+v", len(hits1), hits1)
	}
	if !reflect.DeepEqual(hits1, hits2) {
		t.Fatalf("non-deterministic SearchRequests:\n1=%+v\n2=%+v", hits1, hits2)
	}
}

func TestServiceTranscriptMatchesLegacy(t *testing.T) {
	ctx := context.Background()
	store, _, svc := newTestService(t, t.TempDir())

	n := "transcript"
	p, err := svc.Create(ctx, Input{Name: &n})
	if err != nil {
		t.Fatal(err)
	}
	db, _ := store.Get(ctx, p.ID)

	// Empty agent must serialize non-nil empty arrays.
	emptyRes, err := svc.Transcript(ctx, p.ID, p.OrchestratorAgentID)
	if err != nil {
		t.Fatalf("Transcript(empty): %v", err)
	}
	rawJSON, err := json.Marshal(emptyRes)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawJSON) != `{"messages":[],"compactions":[],"conversations":[]}` {
		t.Fatalf("empty JSON = %s", rawJSON)
	}

	// Missing project and missing agent must return KindNotFound.
	if _, err := svc.Transcript(ctx, "prj_nope", p.OrchestratorAgentID); err == nil {
		t.Fatal("expected error for missing project")
	}
	if _, err := svc.Transcript(ctx, p.ID, "agt_nope"); err == nil {
		t.Fatal("expected error for missing agent")
	}

	// Populate messages, compaction, and clear boundary.
	for i := 0; i < 4; i++ {
		if _, err := db.AppendMessage(ctx, p.OrchestratorAgentID, "user", []byte(`[{"type":"text","text":"msg"}]`)); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			if _, err := db.AddCompaction(ctx, p.OrchestratorAgentID, "compacted summary"); err != nil {
				t.Fatal(err)
			}
		}
		if i == 2 {
			if _, err := db.AddClear(ctx, p.OrchestratorAgentID, "conv_1", "carry over", "model", "earlier topic"); err != nil {
				t.Fatal(err)
			}
		}
	}

	got, err := svc.Transcript(ctx, p.ID, p.OrchestratorAgentID)
	if err != nil {
		t.Fatalf("Transcript: %v", err)
	}
	wantMsgs, err := svc.Messages(ctx, p.ID, p.OrchestratorAgentID)
	if err != nil {
		t.Fatal(err)
	}
	wantMarks, err := svc.Compactions(ctx, p.ID, p.OrchestratorAgentID)
	if err != nil {
		t.Fatal(err)
	}
	wantConvs, err := svc.Conversations(ctx, p.ID, p.OrchestratorAgentID)
	if err != nil {
		t.Fatal(err)
	}
	want := SessionMessages{Messages: wantMsgs, Compactions: wantMarks, Conversations: wantConvs}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Transcript mismatch:\ngot  = %+v\nwant = %+v", got, want)
	}
	if len(got.Messages) != 4 || len(got.Compactions) != 1 || len(got.Conversations) != 1 {
		t.Fatalf("unexpected lengths: %+v", got)
	}
}

func TestListEdgeCases(t *testing.T) {
	ctx := context.Background()
	_, _, svc := newTestService(t, t.TempDir())

	// 0 projects -> non-nil empty slice.
	empty, err := svc.List(ctx)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("List(0) = %+v, %v", empty, err)
	}
	hits, err := svc.SearchRequests(ctx, "hello", 10)
	if err != nil || hits == nil || len(hits) != 0 {
		t.Fatalf("SearchRequests(0) = %+v, %v", hits, err)
	}

	// 1 project -> fast inline path matches Get.
	n := "solo"
	p, err := svc.Create(ctx, Input{Name: &n})
	if err != nil {
		t.Fatal(err)
	}
	one, err := svc.List(ctx)
	if err != nil || len(one) != 1 {
		t.Fatalf("List(1) = %+v, %v", one, err)
	}
	full, err := svc.Get(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(one[0], full.Summary) {
		t.Fatalf("solo Summary mismatch:\nlist = %+v\nget  = %+v", one[0], full.Summary)
	}

	// Cancelled context returns error cleanly.
	cctx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.List(cctx); err == nil {
		t.Fatal("expected error for cancelled context")
	}
}
