package diag

import (
	"strings"
	"testing"
)

func streamScrubOut(writes ...[]byte) string {
	var scrub StreamScrub
	var out strings.Builder
	for _, w := range writes {
		if safe := scrub.Write(w); len(safe) > 0 {
			out.Write(safe)
		}
	}
	if tail := scrub.Flush(); len(tail) > 0 {
		out.Write(tail)
	}
	return out.String()
}

func streamScrubByteByByte(s string) string {
	var scrub StreamScrub
	var out strings.Builder
	for _, b := range []byte(s) {
		if safe := scrub.Write([]byte{b}); len(safe) > 0 {
			out.Write(safe)
		}
	}
	if tail := scrub.Flush(); len(tail) > 0 {
		out.Write(tail)
	}
	return out.String()
}

func assertNoSubstring(t *testing.T, got, forbidden string) {
	t.Helper()
	if strings.Contains(got, forbidden) {
		t.Fatalf("output contains %q: %q", forbidden, got)
	}
}

func TestStreamScrubSplitToken(t *testing.T) {
	secret := "ghp_abcdefghijklmnopqrstuvwxyz1234567890ab"
	got := streamScrubByteByByte(secret)
	assertNoSubstring(t, got, "ghp_")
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
	got := streamScrubOut([]byte(secret[:len(secret)/2]), []byte(secret[len(secret)/2:]))
	assertNoSubstring(t, got, "fk-")
}

func TestStreamScrubSplitKvPrefixAndValue(t *testing.T) {
	const canary = "CANARYVALUE123456"

	t.Run("factory_api_key_colon_chunks", func(t *testing.T) {
		got := streamScrubOut([]byte("FACTORY_API_KEY: "), []byte("fk-"+canary))
		assertNoSubstring(t, got, canary)
		assertNoSubstring(t, got, "fk-")
	})
	t.Run("factory_api_key_colon_bytes", func(t *testing.T) {
		var scrub StreamScrub
		var out strings.Builder
		out.Write(scrub.Write([]byte("FACTORY_API_KEY: ")))
		for _, b := range []byte("fk-" + canary) {
			if safe := scrub.Write([]byte{b}); len(safe) > 0 {
				out.Write(safe)
			}
		}
		out.Write(scrub.Flush())
		assertNoSubstring(t, out.String(), canary)
	})
	t.Run("factory_api_key_opaque_value", func(t *testing.T) {
		got := streamScrubOut([]byte("FACTORY_API_KEY: "), []byte(canary))
		assertNoSubstring(t, got, canary)
	})
	t.Run("authorization_bearer_chunks", func(t *testing.T) {
		got := streamScrubOut([]byte("Authorization: "), []byte("Bearer "+canary))
		assertNoSubstring(t, got, canary)
		assertNoSubstring(t, got, "Bearer "+canary)
	})
	t.Run("token_equals_no_space", func(t *testing.T) {
		got := streamScrubOut([]byte("api_token="), []byte(canary))
		assertNoSubstring(t, got, canary)
	})
	t.Run("password_colon_no_space", func(t *testing.T) {
		got := streamScrubOut([]byte("password:"), []byte(canary))
		assertNoSubstring(t, got, canary)
	})
}
