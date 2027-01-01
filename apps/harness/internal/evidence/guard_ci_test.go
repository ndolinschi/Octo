package evidence_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestCI_AuditSuiteFailsWhenEvidenceDisabled(t *testing.T) {
	if os.Getenv("CI") == "" {
		t.Skip("CI-only mutation gate")
	}
	cmd := exec.Command("go", "test", "-count=1", "-run", "^TestAuditProbeWithoutLogging$", "./internal/evidence")
	cmd.Env = append(os.Environ(), "EVIDENCE_MUTATION_PROBE=1")
	cmd.Dir = filepath.Clean(filepath.Join("..", ".."))
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected mutation probe test to fail when evidence is disabled:\n%s", out)
	}
}
