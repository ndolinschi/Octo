package toolguard

import "testing"

func TestTruncateRunes(t *testing.T) {
	if got := truncateRunes("hello", 10); got != "hello" {
		t.Fatalf("got %q", got)
	}
	emoji := "日本語テスト"
	if got := truncateRunes(emoji, 2); got != "日本…" {
		t.Fatalf("got %q want rune-safe cut", got)
	}
}
