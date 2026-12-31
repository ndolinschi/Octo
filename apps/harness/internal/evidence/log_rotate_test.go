package evidence_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
)

func TestRotationPreservesHashChain(t *testing.T) {
	dir := t.TempDir()
	// ~160 bytes/line; keep two lines per segment so rotations retain the full on-disk chain.
	l, err := evidence.Open(evidence.Options{DataDir: dir, MaxBytes: 350, MaxFiles: 8})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		l.Record(evidence.Input{
			ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied,
			Reason: "fill",
		})
	}
	if _, err := os.Stat(l.Path() + ".1"); err != nil {
		t.Fatal("expected rotated segment .1")
	}
	rep, err := l.Verify()
	if err != nil || !rep.OK {
		t.Fatalf("verify=%+v err=%v", rep, err)
	}
	_ = os.Remove(l.Path() + ".1")
	rep, err = l.Verify()
	if err != nil || rep.OK {
		t.Fatalf("expected missing segment failure, verify=%+v err=%v", rep, err)
	}
}

func TestCrossFilePrevHashLink(t *testing.T) {
	dir := t.TempDir()
	l, err := evidence.Open(evidence.Options{DataDir: dir, MaxBytes: 120, MaxFiles: 2})
	if err != nil {
		t.Fatal(err)
	}
	l.Record(evidence.Input{ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	l.Record(evidence.Input{ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	l.Record(evidence.Input{ProjectID: "p", Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	b, err := os.ReadFile(l.Path() + ".1")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
	var lastInRot evidence.Record
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &lastInRot); err != nil {
		t.Fatal(err)
	}
	active, err := os.ReadFile(l.Path())
	if err != nil {
		t.Fatal(err)
	}
	firstActive := strings.Split(strings.TrimSuffix(string(active), "\n"), "\n")[0]
	var first evidence.Record
	if err := json.Unmarshal([]byte(firstActive), &first); err != nil {
		t.Fatal(err)
	}
	if first.PrevHash != lastInRot.Hash {
		t.Fatalf("active first prevHash=%q rotated tail hash=%q", first.PrevHash, lastInRot.Hash)
	}
}

func TestAppendFailureCounter(t *testing.T) {
	dir := t.TempDir()
	l, err := evidence.Open(evidence.Options{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	evidence.SetGlobal(l)
	l.Record(evidence.Input{Action: evidence.ActionBoundaryCheck, Decision: evidence.DecisionDenied})
	if err := os.Chmod(l.Path(), 0o444); err != nil {
		t.Fatal(err)
	}
	evidence.RecordPrivileged(evidence.Actor{}, "", "touch x", true, "", "")
	if evidence.AppendFailures() == 0 {
		t.Fatal("expected append failure counter > 0")
	}
	rep, _ := l.Verify()
	if rep.AppendFailures == 0 {
		t.Fatalf("verify report missing append failures: %+v", rep)
	}
}
