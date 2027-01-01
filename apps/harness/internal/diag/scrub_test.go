package diag

import (
	"strings"
	"testing"
)

func TestScrub(t *testing.T) {
	t.Parallel()
	const canary = "sk-CANARY_SECRET_abcdef1234567890"
	cases := []struct {
		name string
		in   string
		want []string
		omit []string
	}{
		{
			name: "bearer token",
			in:   "curl -H 'Authorization: Bearer " + canary + "'",
			omit: []string{canary, "Bearer " + canary},
			want: []string{"[redacted]", "Authorization"},
		},
		{
			name: "basic auth url",
			in:   "https://user:supersecret@example.com/path",
			omit: []string{"supersecret"},
			want: []string{"[redacted]@"},
		},
		{
			name: "query token param",
			in:   "https://api.example.com/data?token=" + canary + "&q=1",
			omit: []string{canary},
			want: []string{"token=[redacted]"},
		},
		{
			name: "query and kv access_token",
			in:   "GET https://x/?token=SECRET&ok=1 access_token=AT",
			omit: []string{"SECRET", "AT"},
			want: []string{"token=[redacted]", "[redacted]"},
		},
		{
			name: "xox style key",
			in:   "header xoxb-CANARY-SLACK-TOKEN-1234567890",
			omit: []string{"xoxb-CANARY"},
			want: []string{"[redacted]"},
		},
		{
			name: "slack token bare",
			in:   "xoxb-12345678901234567890123456789012",
			omit: []string{"xoxb"},
			want: []string{"[redacted]"},
		},
		{
			name: "kv secret",
			in:   `export API_KEY=` + canary,
			omit: []string{canary},
			want: []string{"API_KEY=", "[redacted]"},
		},
		{
			name: "preserve harness placeholder",
			in:   `secret=[REDACTED_IN_CODEMODE]`,
			want: []string{"[REDACTED_IN_CODEMODE]"},
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := Scrub(tc.in)
			for _, bad := range tc.omit {
				if bad != "" && strings.Contains(got, bad) {
					t.Fatalf("scrub leaked %q in %q", bad, got)
				}
			}
			for _, good := range tc.want {
				if good != "" && !strings.Contains(got, good) {
					t.Fatalf("expected %q in scrubbed %q", good, got)
				}
			}
		})
	}
}
