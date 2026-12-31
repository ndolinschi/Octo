package diag_test

import (
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
)

func TestScrubQueryAndSlackTokens(t *testing.T) {
	in := "GET https://x/?token=SECRET&ok=1 access_token=AT"
	out := diag.Scrub(in)
	if strings.Contains(out, "SECRET") || strings.Contains(out, "AT") {
		t.Fatalf("scrub = %q", out)
	}
	out = diag.Scrub("xoxb-12345678901234567890123456789012")
	if strings.Contains(out, "xoxb") {
		t.Fatalf("scrub slack = %q", out)
	}
}
