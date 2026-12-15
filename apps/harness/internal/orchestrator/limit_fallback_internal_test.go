package orchestrator

import (
	"strings"
	"testing"
)

func TestSelectLimitFallback(t *testing.T) {
	list := []string{"acp:a@work", "acp:b", "acp:c", "opencode:claude-sonnet-4-5"}
	allOK := func(ref string) (string, bool, string) { return ref, true, "" }

	t.Run("picks first usable in order", func(t *testing.T) {
		got, ok, skipped := selectLimitFallback(list, nil, "primary", 0, allOK)
		if !ok || got != "acp:a@work" || len(skipped) != 0 {
			t.Fatalf("got=(%q,%v,%+v)", got, ok, skipped)
		}
	})

	t.Run("skips tried entries and failed agent ID", func(t *testing.T) {
		tried := map[string]bool{"acp:b": true}
		got, ok, skipped := selectLimitFallback(list, tried, "a@work", 1, allOK)
		if !ok || got != "acp:c" {
			t.Fatalf("got=(%q,%v), want acp:c (skipped=%+v)", got, ok, skipped)
		}
		if len(skipped) != 1 || skipped[0].Ref != "acp:a@work" {
			t.Fatalf("expected failed agent recorded in skipped, got %+v", skipped)
		}
	})

	t.Run("skips unusable candidates and preserves reasons", func(t *testing.T) {
		check := func(ref string) (string, bool, string) {
			switch ref {
			case "acp:a@work":
				return "Fake A Work", false, "not logged in"
			case "acp:b":
				return "Fake B", false, "at its usage limit until 15:00"
			case "acp:c":
				return "Fake C", true, ""
			default:
				return ref, false, "no API key configured"
			}
		}
		got, ok, skipped := selectLimitFallback(list, nil, "primary", 0, check)
		if !ok || got != "acp:c" {
			t.Fatalf("got=(%q,%v), want acp:c", got, ok)
		}
		if len(skipped) != 2 || skipped[0].Label != "Fake A Work" || skipped[0].Reason != "not logged in" || skipped[1].Label != "Fake B" {
			t.Fatalf("skipped = %+v", skipped)
		}
	})

	t.Run("enforces hop cap of min(len(list), 3)", func(t *testing.T) {
		// With 4 entries, max hops is 3: hopsDone=3 must stop immediately.
		if got, ok, _ := selectLimitFallback(list, nil, "", maxLimitFallbackHops, allOK); ok || got != "" {
			t.Fatalf("hop cap not enforced at maxLimitFallbackHops: got=(%q,%v)", got, ok)
		}
		// With 2 entries, max hops is 2: hopsDone=2 must stop immediately.
		if got, ok, _ := selectLimitFallback(list[:2], nil, "", 2, allOK); ok || got != "" {
			t.Fatalf("hop cap not enforced at len(list)=2: got=(%q,%v)", got, ok)
		}
	})

	t.Run("exhausted returns ok=false and all skip reasons", func(t *testing.T) {
		check := func(ref string) (string, bool, string) {
			return ref, false, "not available"
		}
		got, ok, skipped := selectLimitFallback(list[:2], nil, "", 0, check)
		if ok || got != "" || len(skipped) != 2 {
			t.Fatalf("exhausted = (%q,%v,%+v)", got, ok, skipped)
		}
	})
}

func TestLimitFallbackHandoff(t *testing.T) {
	msg := limitFallbackHandoff("Claude Code · Work")
	if len(msg) >= 600 {
		t.Fatalf("handoff too long: %d chars", len(msg))
	}
	for _, want := range []string{
		"Claude Code · Work",
		"usage limit",
		"partial edits",
		"git status",
		"Changes tab",
		"not restart",
	} {
		if !strings.Contains(strings.ToLower(msg), strings.ToLower(want)) {
			t.Fatalf("handoff %q missing %q", msg, want)
		}
	}
}
