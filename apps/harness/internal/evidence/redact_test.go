package evidence_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
)

const canary = evidence.TestCanarySecret

func TestRedactArgvTableNeverLeaksCanary(t *testing.T) {
	cases := []string{
		"curl -H 'Authorization: Bearer " + canary + "' https://example.com",
		"curl -H Authorization: Bearer " + canary,
		"tool --password " + canary,
		"tool -p " + canary,
		"echo " + canary,
		"curl 'https://example.com/?token=" + canary + "'",
		"curl https://user:" + canary + "@example.com/path",
		"export KEY=sk-" + strings.Repeat("a", 20),
		"gh auth login --token ghp_" + strings.Repeat("x", 20),
		"slack --token xoxb-" + strings.Repeat("y", 20),
	}
	for _, cmd := range cases {
		argv := evidence.RedactArgv(cmd)
		b, _ := json.Marshal(argv)
		if strings.Contains(string(b), canary) {
			t.Fatalf("argv leaked canary for %q: %s", cmd, b)
		}
		flat := evidence.RedactText(cmd)
		if strings.Contains(flat, canary) {
			t.Fatalf("RedactText leaked for %q: %q", cmd, flat)
		}
	}
}

func TestEvidenceJSONLNeverLeaksCanary(t *testing.T) {
	dir := t.TempDir()
	l, err := evidence.Open(evidence.Options{DataDir: dir, MaxBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	cmd := "curl -H 'Authorization: Bearer " + canary + "' https://x.example/?access_token=" + canary
	evidence.SetGlobal(l)
	l.Record(evidence.Input{
		ProjectID: "p1",
		Action:    evidence.ActionPrivilegedCommand,
		Reason:    "reason mentions " + canary,
		Paths:     []string{"https://x.example/?token=" + canary},
		Decision:  evidence.DecisionDenied,
	})
	// Record via privileged hook path using command string
	evidence.RecordPrivileged(evidence.Actor{ProjectID: "p1"}, "", cmd, false, "see "+canary, evidence.RuleApprovalDenied)
	raw, err := os.ReadFile(l.Path())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), canary) {
		t.Fatalf("evidence.jsonl leaked canary:\n%s", raw)
	}
	items, _, err := l.Read("p1", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	out, _ := json.Marshal(items)
	if strings.Contains(string(out), canary) {
		t.Fatalf("read leaked canary: %s", out)
	}
}
