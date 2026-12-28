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
	st.Record(Call{ID: "4", Tool: "t", Reason: "r", ProjectID: "", SessionID: "s1"})
	items, total := st.List("p1", "s1", 10)
	if total != 1 || len(items) != 1 || items[0].ID != "1" {
		t.Fatalf("filtered=%v total=%d", items, total)
	}
}

func TestStoreListEmptySliceJSON(t *testing.T) {
	st := New(10)
	items, total := st.List("p1", "", 10)
	if total != 0 || items == nil || len(items) != 0 {
		t.Fatalf("items=%v total=%d want empty non-nil slice", items, total)
	}
}

func TestStoreRecordTruncatesFields(t *testing.T) {
	st := New(10)
	long := stringsRepeat("あ", 200)
	c := st.Record(Call{ID: "x", Tool: long, ArgsPreview: long, Reason: long, RuleID: long, PluginID: long})
	if len([]rune(c.Tool)) > 129 {
		t.Fatalf("tool not truncated: len=%d", len([]rune(c.Tool)))
	}
	if len([]rune(c.ArgsPreview)) > 281 {
		t.Fatalf("args not truncated")
	}
}

func stringsRepeat(s string, n int) string {
	out := make([]byte, 0, len(s)*n)
	for range n {
		out = append(out, s...)
	}
	return string(out)
}
