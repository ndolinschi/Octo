package limitfallback

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type shellGit struct{}

func (shellGit) Run(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	return cmd.Output()
}

func initRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init")
	runGit(t, dir, "config", "user.email", "t@example.com")
	runGit(t, dir, "config", "user.name", "t")
	_ = os.WriteFile(filepath.Join(dir, "README.md"), []byte("hi\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, ".env"), []byte("SECRET=x\n"), 0o644)
	runGit(t, dir, "add", "README.md", ".env")
	runGit(t, dir, "commit", "-m", "init")
	_ = os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644)
	runGit(t, dir, "checkout", "-b", "feature/limit")
	return dir
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func TestBuildHandoffIncludesGoalBranchAndDiff(t *testing.T) {
	dir := initRepo(t)
	reset := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC)
	out := Build(context.Background(), shellGit{}, Params{
		FromLabel:   "Claude Code · Work",
		Goal:        "Fix the auth bug",
		Progress:    "Touched README",
		LimitReason: "usage limit reached",
		ResetsAt:    &reset,
		RepoDir:     dir,
	})
	for _, want := range []string{
		"Claude Code · Work",
		"usage limit reached",
		"resets 16:00",
		"Task goal:",
		"Fix the auth bug",
		"Progress so far:",
		"Branch: feature/limit",
		"Diff stat:",
		"README.md",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("handoff missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "SECRET") || strings.Contains(out, ".env") {
		t.Fatalf("handoff leaked secret paths: %s", out)
	}
}

func TestBuildHandoffTruncatesLargeDiff(t *testing.T) {
	dir := initRepo(t)
	_ = os.WriteFile(filepath.Join(dir, "README.md"), []byte(strings.Repeat("y\n", 20_000)), 0o644)
	out := Build(context.Background(), shellGit{}, Params{
		FromLabel: "A", Goal: "g", RepoDir: dir, MaxDiffBytes: 512,
	})
	if !strings.Contains(out, "[Octo: diff truncated at 512 bytes]") {
		t.Fatalf("expected truncation marker: len=%d", len(out))
	}
}

func TestBuildHandoffNoRepo(t *testing.T) {
	out := Build(context.Background(), nil, Params{FromLabel: "A", Goal: "only goal"})
	if !strings.Contains(out, "only goal") || strings.Contains(out, "Diff stat") {
		t.Fatalf("unexpected handoff: %q", out)
	}
}
