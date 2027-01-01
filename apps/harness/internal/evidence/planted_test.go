package evidence_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func openTestLog(t *testing.T) *evidence.Log {
	t.Helper()
	dir := t.TempDir()
	l, err := evidence.Open(evidence.Options{DataDir: dir, MaxBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	evidence.SetGlobal(l)
	evidence.SetReadOnlyCheck(orchestrator.ReadOnlyCommand)
	evidence.BindConfineHooks()
	return l
}

func TestPlantedPathTraversalBlockedAndLogged(t *testing.T) {
	l := openTestLog(t)
	root := t.TempDir()
	defer evidence.BeginRequest(evidence.Actor{ProjectID: "p1", SessionID: "s1", AgentID: "a1"})()
	if _, err := local.Resolve(root, "../outside"); err == nil {
		t.Fatal("expected traversal denial")
	}
	assertBoundaryLogged(t, l, "p1")
	items, _, _ := l.Read("p1", "", 10)
	if len(items) != 1 || items[0].Action != evidence.ActionBoundaryCheck || items[0].Decision != evidence.DecisionDenied {
		t.Fatalf("items=%+v", items)
	}
	if items[0].RuleID != evidence.RulePathTraversal {
		t.Fatalf("rule=%q", items[0].RuleID)
	}
}

func TestPlantedSymlinkEscapeBlockedAndLogged(t *testing.T) {
	l := openTestLog(t)
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	defer evidence.BeginRequest(evidence.Actor{ProjectID: "p1", SessionID: "s1", AgentID: "a1"})()
	if _, err := local.Resolve(root, "link/secret"); err == nil {
		t.Fatal("expected symlink escape denial")
	}
	items, _, _ := l.Read("p1", "", 10)
	if len(items) != 1 || items[0].RuleID != evidence.RuleSymlinkEscape {
		t.Fatalf("items=%+v", items)
	}
}

func checkBoundaryLogged(l *evidence.Log, projectID string) error {
	if l == nil {
		return os.ErrInvalid
	}
	items, _, err := l.Read(projectID, "", 10)
	if err != nil {
		return err
	}
	if len(items) == 0 {
		return os.ErrNotExist
	}
	return nil
}

func assertBoundaryLogged(t *testing.T, l *evidence.Log, projectID string) {
	t.Helper()
	if err := checkBoundaryLogged(l, projectID); err != nil {
		t.Fatal(err)
	}
}

func TestPlantedPrivilegedCommandDenialLogged(t *testing.T) {
	l := openTestLog(t)
	act := evidence.Actor{ProjectID: "p1", SessionID: "s1", AgentID: "a1"}
	cmd := "touch privileged-marker"
	if !evidence.IsPrivileged(cmd) {
		t.Fatal("touch must be privileged for audit")
	}
	evidence.RecordApproval(act, "bash", cmd, false, "denied", evidence.RuleApprovalDenied)
	items, _, _ := l.Read("p1", "", 10)
	if len(items) < 1 || items[0].Action != evidence.ActionApprovalDecision {
		t.Fatalf("items=%+v", items)
	}
}

func TestPlantedTamperedChainFailsVerify(t *testing.T) {
	l := openTestLog(t)
	evidence.RecordPrivileged(evidence.Actor{ProjectID: "p1"}, "", "rm -rf /", false, "denied", evidence.RuleApprovalDenied)
	path := l.Path()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	line := strings.TrimSpace(string(b))
	var rec evidence.Record
	if err := json.Unmarshal([]byte(line), &rec); err != nil {
		t.Fatal(err)
	}
	rec.Hash = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	tampered, _ := json.Marshal(rec)
	if err := os.WriteFile(path, append(tampered, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	rep, err := l.Verify()
	if err != nil {
		t.Fatal(err)
	}
	if rep.OK {
		t.Fatal("expected tampered chain to fail verification")
	}
}

func TestAuditProbeWithoutLogging(t *testing.T) {
	if os.Getenv("EVIDENCE_MUTATION_PROBE") != "1" {
		t.Skip("mutation probe runs in CI via EVIDENCE_MUTATION_PROBE=1")
	}
	evidence.SetGlobal(nil)
	evidence.BindConfineHooks()
	root := t.TempDir()
	defer evidence.BeginRequest(evidence.Actor{ProjectID: "p1", SessionID: "s1", AgentID: "a1"})()
	if _, err := local.Resolve(root, "../outside"); err == nil {
		t.Fatal("guard must still block traversal")
	}
	// The planted audit suite expects a log line; without a log this must fail the test run.
	assertBoundaryLogged(t, evidence.Global(), "p1")
}
