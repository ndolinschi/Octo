package diag

import (
	"strings"
	"testing"
)

func TestStreamScrubSplitToken(t *testing.T) {
	secret := "ghp_abcdefghijklmnopqrstuvwxyz1234567890ab"
	var scrub StreamScrub
	var out strings.Builder
	for _, b := range []byte(secret) {
		if safe := scrub.Write([]byte{b}); len(safe) > 0 {
			out.Write(safe)
		}
	}
	if tail := scrub.Flush(); len(tail) > 0 {
		out.Write(tail)
	}
	got := out.String()
	if strings.Contains(got, "ghp_") {
		t.Fatalf("leaked secret in %q", got)
	}
	if !strings.Contains(got, "[redacted]") {
		t.Fatal("expected redaction marker")
	}
}

func TestStreamScrubPublishesShortPromptLine(t *testing.T) {
	var scrub StreamScrub
	out := scrub.Write([]byte("code? "))
	if string(out) != "code? " {
		t.Fatalf("got %q", out)
	}
}

func TestStreamScrubFactoryKey(t *testing.T) {
	secret := "FACTORY_API_KEY=fk-" + strings.Repeat("a", 40)
	var scrub StreamScrub
	var out strings.Builder
	half := len(secret) / 2
	out.Write(scrub.Write([]byte(secret[:half])))
	out.Write(scrub.Write([]byte(secret[half:])))
	out.Write(scrub.Flush())
	got := out.String()
	if strings.Contains(got, "fk-") {
		t.Fatalf("leaked factory key in %q", got)
	}
}
