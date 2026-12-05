package projectstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"reflect"
	"sync"
	"testing"
	"time"
)

func TestStoreCacheConsistencyAndConcurrency(t *testing.T) {
	ctx := context.Background()
	s := newStore(t)

	// Create and warm cache.
	db1, err := s.CreateWithID(ctx, "prj_one", NewProject{Name: "one", ModelsJSON: `{}`, MaxDepth: 3})
	if err != nil {
		t.Fatal(err)
	}
	got1, err := s.Get(ctx, "prj_one")
	if err != nil || got1 != db1 {
		t.Fatalf("Get warm = %v %v, want %v", got1, err, db1)
	}

	// Evict removes cached *DB; next Get reopens a new *DB.
	s.Evict("prj_one")
	got2, err := s.Get(ctx, "prj_one")
	if err != nil || got2 == db1 {
		t.Fatalf("Get after Evict = %v (same=%v) err=%v", got2, got2 == db1, err)
	}

	// Delete clears cache, registry, and disk.
	if err := s.Delete(ctx, "prj_one"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(ctx, "prj_one"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get after Delete = %v, want ErrNotFound", err)
	}

	// Create another project and verify concurrent Get/Evict/Create/Delete under -race.
	var ids []string
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("prj_c%d", i)
		if _, err := s.CreateWithID(ctx, id, NewProject{Name: id, ModelsJSON: `{}`, MaxDepth: 2}); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 64)
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for step := 0; step < 30; step++ {
				id := ids[(worker+step)%len(ids)]
				db, err := s.Get(ctx, id)
				if err != nil && !errors.Is(err, ErrNotFound) {
					errs <- fmt.Errorf("Get(%s): %w", id, err)
					return
				}
				if db != nil {
					if _, err := db.Info(ctx); err != nil {
						// Evict/Delete may close db concurrently in this stress test.
						_ = err
					}
				}
				if step%7 == 0 {
					s.Evict(id)
				}
				if step%11 == 0 {
					_ = s.Unavailable(id)
				}
			}
		}(g)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 6; i++ {
			id := fmt.Sprintf("prj_dyn_%d", i)
			if _, err := s.CreateWithID(ctx, id, NewProject{Name: id, ModelsJSON: `{}`, MaxDepth: 2}); err != nil {
				errs <- fmt.Errorf("CreateWithID(%s): %w", id, err)
				return
			}
			if _, err := s.Get(ctx, id); err != nil {
				errs <- fmt.Errorf("Get(%s): %w", id, err)
				return
			}
			if err := s.Delete(ctx, id); err != nil {
				errs <- fmt.Errorf("Delete(%s): %w", id, err)
				return
			}
			if _, err := s.Get(ctx, id); !errors.Is(err, ErrNotFound) {
				errs <- fmt.Errorf("Get after delete(%s) = %v", id, err)
				return
			}
		}
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	// Verify Classify caches UnavailableError on Get and Delete clears both cache and registry.
	if _, err := s.CreateWithID(ctx, "prj_bad", NewProject{Name: "bad", ModelsJSON: `{}`, MaxDepth: 2}); err != nil {
		t.Fatal(err)
	}
	var ue *UnavailableError
	if got := s.Classify("prj_bad", fs.ErrPermission); !errors.As(got, &ue) {
		t.Fatalf("Classify(bad) = %v, want *UnavailableError", got)
	}
	ue = nil
	if _, err := s.Get(ctx, "prj_bad"); !errors.As(err, &ue) {
		t.Fatalf("Get(bad) = %v, want *UnavailableError", err)
	}
	if err := s.Delete(ctx, "prj_bad"); err != nil {
		t.Fatalf("Delete(bad): %v", err)
	}
	if _, err := s.Get(ctx, "prj_bad"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get(deleted bad) = %v, want ErrNotFound", err)
	}
}

func TestNormalizeContentEdgeCases(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	boolPtr := func(b bool) *bool { return &b }
	intPtr := func(i int) *int { return &i }

	cases := []struct {
		name string
		raw  string
		want []ContentBlock
	}{
		{name: "empty", raw: "", want: []ContentBlock{}},
		{name: "whitespace", raw: "   \n\t ", want: []ContentBlock{}},
		{name: "null", raw: "null", want: []ContentBlock{}},
		{name: "object", raw: `{"type":"text","text":"x"}`, want: []ContentBlock{}},
		{name: "invalid_json", raw: "[invalid", want: []ContentBlock{}},
		{name: "empty_string", raw: `""`, want: []ContentBlock{}},
		{name: "bare_string_padded", raw: `  "hello world"  `, want: []ContentBlock{{Type: "text", Text: strPtr("hello world")}}},
		{name: "empty_array", raw: ` [] `, want: []ContentBlock{}},
		{
			name: "tool_use_and_result_multipart",
			raw: ` [
				{"type":"text","text":""},
				{"type":"thinking","thinking":"secret"},
				{"type":"text","text":"hi"},
				{"type":"image","attachment_id":""},
				{"type":"image","attachment_id":"att_1","name":"a.png","media_type":"image/png","width":10,"height":20},
				{"type":"tool_use","id":"t1","name":"bash"},
				{"type":"tool_result","tool_use_id":"t1","content":"ok","is_error":false},
				{"type":"tool_result","tool_use_id":"t2","content":[{"type":"image"},{"type":"text","text":"a"},{"type":"text","text":"b"}],"is_error":true},
				{"type":"tool_result","tool_use_id":"t3","content":null,"is_error":false}
			]`,
			want: []ContentBlock{
				{Type: "text", Text: strPtr("hi")},
				{Type: "image", AttachmentID: strPtr("att_1"), Name: strPtr("a.png"), MediaType: strPtr("image/png"), Width: intPtr(10), Height: intPtr(20)},
				{Type: "tool_use", ID: strPtr("t1"), Name: strPtr("bash"), Input: json.RawMessage(`{}`)},
				{Type: "tool_result", ToolUseID: strPtr("t1"), Content: strPtr("ok"), IsError: boolPtr(false)},
				{Type: "tool_result", ToolUseID: strPtr("t2"), Content: strPtr("ab"), IsError: boolPtr(true)},
				{Type: "tool_result", ToolUseID: strPtr("t3"), Content: strPtr(""), IsError: boolPtr(false)},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeContent([]byte(tc.raw))
			if got == nil {
				t.Fatal("NormalizeContent returned nil slice, want non-nil")
			}
			if !reflect.DeepEqual(got, tc.want) {
				gb, _ := json.Marshal(got)
				wb, _ := json.Marshal(tc.want)
				t.Fatalf("NormalizeContent(%s) = %s, want %s", tc.name, gb, wb)
			}
		})
	}
}

func TestAppendMessageAndUpdateAgentTouch(t *testing.T) {
	ctx := context.Background()
	db := create(t, newStore(t), "touch")
	orch, _ := db.Orchestrator(ctx)

	info0, err := db.Info(ctx)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Millisecond)

	if _, err := db.AppendMessage(ctx, orch.ID, "user", textRaw("hello")); err != nil {
		t.Fatal(err)
	}
	info1, err := db.Info(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if info1.UpdatedAt <= info0.UpdatedAt {
		t.Fatalf("AppendMessage did not advance updated_at: before=%s after=%s", info0.UpdatedAt, info1.UpdatedAt)
	}

	time.Sleep(2 * time.Millisecond)
	child, err := db.CreateAgent(ctx, NewAgent{
		ParentID: &orch.ID, Depth: 1, Role: "worker", Title: "w", Model: "m", Status: StatusRunning,
	})
	if err != nil {
		t.Fatal(err)
	}
	info2, _ := db.Info(ctx)
	if info2.UpdatedAt <= info1.UpdatedAt {
		t.Fatalf("CreateAgent did not advance updated_at: before=%s after=%s", info1.UpdatedAt, info2.UpdatedAt)
	}
	if _, err := db.CreateAgentSession(ctx, child, "", 0); err != nil {
		t.Fatal(err)
	}

	time.Sleep(2 * time.Millisecond)
	done := StatusCompleted
	res := "done"
	updated, err := db.UpdateAgent(ctx, child.ID, AgentPatch{Status: &done, Result: &res})
	if err != nil || updated.Status != StatusCompleted || updated.Result == nil || *updated.Result != "done" {
		t.Fatalf("UpdateAgent = %+v, %v", updated, err)
	}
	info3, _ := db.Info(ctx)
	if info3.UpdatedAt <= info2.UpdatedAt {
		t.Fatalf("UpdateAgent did not advance updated_at: before=%s after=%s", info2.UpdatedAt, info3.UpdatedAt)
	}
	sess, err := db.SessionOfAgent(ctx, child.ID)
	if err != nil || sess.State != SessionIdle {
		t.Fatalf("agent session not synced: %+v, %v", sess, err)
	}

	// Missing agent returns ErrNotFound and leaves updated_at unchanged.
	if _, err := db.UpdateAgent(ctx, "agt_missing", AgentPatch{Status: &done}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UpdateAgent(missing) = %v, want ErrNotFound", err)
	}
	info4, _ := db.Info(ctx)
	if info4.UpdatedAt != info3.UpdatedAt {
		t.Fatalf("UpdateAgent(missing) mutated updated_at: %s -> %s", info3.UpdatedAt, info4.UpdatedAt)
	}
}
