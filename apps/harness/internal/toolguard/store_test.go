package toolguard

import (
	"testing"
	"time"
)

func TestStoreRecordDedupesAndRings(t *testing.T) {
	st := New(3)
	fixed := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	st.now = func() time.Time { return fixed }
	st.Record(Call{ID: "a", Tool: "bash", Reason: "one", ProjectID: "p1"})
	st.Record(Call{ID: "b", Tool: "bash", Reason: "two", ProjectID: "p1"})
	st.Record(Call{ID: "a", Tool: "bash", Reason: "dup", ProjectID: "p1"})
	st.Record(Call{ID: "c", Tool: "read", Reason: "three", ProjectID: "p1"})
	st.Record(Call{ID: "d", Tool: "write", Reason: "four", ProjectID: "p1"})
	items, total := st.List("p1", "", 10)
	if total != 3 {
		t.Fatalf("total=%d want 3 (a deduped, ring dropped oldest)", total)
	}
	if len(items) != 3 || items[0].ID != "d" || items[2].ID != "b" {
		t.Fatalf("order/items=%v", items)
	}
}

func TestStoreListFilters(t *testing.T) {
	st := New(10)
	st.Record(Call{ID: "1", Tool: "t", Reason: "r", ProjectID: "p1", SessionID: "s1"})
	st.Record(Call{ID: "2", Tool: "t", Reason: "r", ProjectID: "p1", SessionID: "s2"})
	st.Record(Call{ID: "3", Tool: "t", Reason: "r", ProjectID: "p2"})
	items, total := st.List("p1", "s1", 10)
	if total != 1 || len(items) != 1 || items[0].ID != "1" {
		t.Fatalf("filtered=%v total=%d", items, total)
	}
}
