package evidence_test

import (
	"os"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
)

func TestHashChainAcrossRecords(t *testing.T) {
	dir := t.TempDir()
	l, err := evidence.Open(evidence.Options{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	l.Record(evidence.Input{ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied, RuleID: "r1"})
	l.Record(evidence.Input{ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied, RuleID: "r2"})
	rep, err := l.Verify()
	if err != nil || !rep.OK || rep.Records != 2 {
		t.Fatalf("verify=%+v err=%v", rep, err)
	}
}

func TestRemovedLineBreaksChain(t *testing.T) {
	l := openTestLog(t)
	l.Record(evidence.Input{Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	l.Record(evidence.Input{Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	b, err := os.ReadFile(l.Path())
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
	if len(lines) < 2 {
		t.Fatal("need two lines")
	}
	if err := os.WriteFile(l.Path(), []byte(lines[1]+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rep, err := l.Verify()
	if err != nil || rep.OK {
		t.Fatalf("expected broken chain, rep=%+v err=%v", rep, err)
	}
}
