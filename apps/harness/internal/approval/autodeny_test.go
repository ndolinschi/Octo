package approval

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// recorder keeps the events a Manager publishes and counts its change calls.
type recorder struct {
	mu      sync.Mutex
	events  []string
	fields  []map[string]any
	changes int
}

func (r *recorder) publish(_, typ string, f map[string]any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, typ)
	r.fields = append(r.fields, f)
}

func (r *recorder) changed(string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.changes++
}

func (r *recorder) snapshot() ([]string, []map[string]any, int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.events...), append([]map[string]any(nil), r.fields...), r.changes
}

// wantAutoDenied checks that a request nobody answered was denied with why,
// announced as resolved (deny) once, and left the pending list.
func wantAutoDenied(t *testing.T, m *Manager, rec *recorder, got Resolution, why string) {
	t.Helper()
	if got.Decision != Deny || got.Note != why {
		t.Fatalf("resolution = %+v, want deny %q", got, why)
	}
	events, fields, changes := rec.snapshot()
	if len(events) != 2 || events[0] != "approval.requested" || events[1] != "approval.resolved" {
		t.Fatalf("events = %v", events)
	}
	id := fields[0]["approval"].(Approval).ID
	if fields[1]["id"] != id || fields[1]["decision"] != Deny {
		t.Fatalf("resolved event = %v, want id %s deny", fields[1], id)
	}
	if changes != 2 {
		t.Fatalf("changed called %d times, want 2 (requested, resolved)", changes)
	}
	if m.Count("p") != 0 || len(m.List("p")) != 0 {
		t.Fatalf("still pending: %v", m.List("p"))
	}
	if _, ok := m.Pending("p", id); ok {
		t.Fatal("Pending still finds the denied request")
	}
	// A late answer finds nothing to answer.
	if err := m.Resolve("p", id, Resolution{Decision: Allow}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("late Resolve = %v, want ErrNotFound", err)
	}
}

func TestRequestNobodyAnsweredIsDenied(t *testing.T) {
	rec := &recorder{}
	m := New(rec.publish, rec.changed, 20*time.Millisecond)
	got := m.Request(context.Background(), "p", Approval{TurnID: 1, Kind: KindCommand, Title: "rm -rf build"})
	wantAutoDenied(t, m, rec, got, "nobody answered within 20ms")
	if w := m.TakeWaited("p", 1); w <= 0 {
		t.Fatalf("the turn's wait was not counted: %v", w)
	}
}

func TestRequestOfACancelledTurnIsDenied(t *testing.T) {
	rec := &recorder{}
	m := New(rec.publish, rec.changed, time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan Resolution, 1)
	go func() { done <- m.Request(ctx, "p", Approval{TurnID: 1, Kind: KindWrite, Title: "write a.txt"}) }()
	for i := 0; i < 1000 && m.Count("p") == 0; i++ {
		time.Sleep(time.Millisecond)
	}
	if m.Count("p") != 1 {
		t.Fatal("the request was not registered")
	}
	cancel()
	select {
	case got := <-done:
		wantAutoDenied(t, m, rec, got, "the turn was cancelled")
	case <-time.After(5 * time.Second):
		t.Fatal("a cancelled turn kept waiting for its approval")
	}
}

// An answer that slips in just before the automatic deny wins, and the
// request is announced as resolved once, with the user's decision.
func TestAnswerBeatsAutoDeny(t *testing.T) {
	rec := &recorder{}
	m := New(rec.publish, rec.changed, time.Hour)
	it := &item{a: Approval{ID: "apr_race", TurnID: 1}, ch: make(chan Resolution, 1)}
	m.pending["p"] = map[string]*item{it.a.ID: it}
	if err := m.Resolve("p", it.a.ID, Resolution{Decision: AllowForTurn, Note: "ok"}); err != nil {
		t.Fatal(err)
	}
	got := m.autoDeny("p", it, "nobody answered within 1h")
	if got.Decision != AllowForTurn || got.Note != "ok" {
		t.Fatalf("resolution = %+v, want the user's answer", got)
	}
	events, fields, _ := rec.snapshot()
	if len(events) != 1 || events[0] != "approval.resolved" || fields[0]["decision"] != AllowForTurn {
		t.Fatalf("events = %v %v, want one resolved with the user's decision", events, fields)
	}
}

// A negative timeout never denies on its own: only the turn's end does.
func TestNegativeTimeoutWaitsForTheTurn(t *testing.T) {
	rec := &recorder{}
	m := New(rec.publish, rec.changed, -1)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	got := m.Request(ctx, "p", Approval{TurnID: 1})
	if got.Decision != Deny || got.Note != "the turn was cancelled" || time.Since(start) < 50*time.Millisecond {
		t.Fatalf("resolution = %+v after %v", got, time.Since(start))
	}
}

func TestResolveRejectsAnUnknownDecision(t *testing.T) {
	m := New(func(string, string, map[string]any) {}, nil, time.Hour)
	if err := m.Resolve("p", "apr_x", Resolution{Decision: "maybe"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Resolve(maybe) = %v, want ErrInvalid", err)
	}
	if err := m.Resolve("p", "apr_x", Resolution{Decision: Allow}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Resolve(unknown id) = %v, want ErrNotFound", err)
	}
}
