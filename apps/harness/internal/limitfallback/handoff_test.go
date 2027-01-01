package limitfallback

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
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

func TestClipUTF8DoesNotSplitRune(t *testing.T) {
	// U+20AC euro sign is 3 bytes; clip at 2 must drop the whole rune.
	b := []byte("a\xe2\x82\xac")
	got := clipUTF8(b, 2)
	if !utf8.Valid(got) {
		t.Fatalf("invalid utf8: %q", got)
	}
}

func TestBuildHandoffStagedChangesAndUntracked(t *testing.T) {
	dir := t.TempDir()
	runGit(t, dir, "init")
	runGit(t, dir, "config", "user.email", "t@example.com")
	runGit(t, dir, "config", "user.name", "t")
	_ = os.WriteFile(filepath.Join(dir, "tracked.txt"), []byte("one\n"), 0o644)
	runGit(t, dir, "add", "tracked.txt")
	runGit(t, dir, "commit", "-m", "init")
	_ = os.WriteFile(filepath.Join(dir, "tracked.txt"), []byte("two\n"), 0o644)
	runGit(t, dir, "add", "tracked.txt")
	_ = os.WriteFile(filepath.Join(dir, "new-file.go"), []byte("package x\n"), 0o644)
	out := Build(context.Background(), shellGit{}, Params{FromLabel: "A", Goal: "g", RepoDir: dir})
	if !strings.Contains(out, "tracked.txt") || !strings.Contains(out, "Untracked files:") || !strings.Contains(out, "new-file.go") {
		t.Fatalf("want staged diff and untracked name:\n%s", out)
	}
}

func TestHandoffScrubsSecretsAndExcludesNestedEnv(t *testing.T) {
	dir := t.TempDir()
	runGit(t, dir, "init")
	runGit(t, dir, "config", "user.email", "t@example.com")
	runGit(t, dir, "config", "user.name", "t")
	_ = os.MkdirAll(filepath.Join(dir, "apps", "x", "config", "secrets"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "pkg"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "pkg", "auth.go"), []byte("package pkg\nconst Safe = 1\n"), 0o644)
	runGit(t, dir, "add", "pkg/auth.go")
	runGit(t, dir, "commit", "-m", "init")
	// Nested env: tracked change and untracked copy must not appear in handoff.
	_ = os.WriteFile(filepath.Join(dir, "apps", "x", ".env"), []byte("API_KEY=top-secret\n"), 0o644)
	runGit(t, dir, "add", "apps/x/.env")
	_ = os.WriteFile(filepath.Join(dir, "config", "secrets", "id.pem"), []byte("-----BEGIN PRIVATE KEY-----\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("visible\n"), 0o644)
	// Working tree edits with canary secrets in an ordinary source diff.
	_ = os.WriteFile(filepath.Join(dir, "pkg", "auth.go"), []byte(`package pkg

const Key = "sk-CANARY1234567890abcdefghij"
const H = "Authorization: Bearer CANARY-token-value-xyz"
`), 0o644)
	out := Build(context.Background(), shellGit{}, Params{FromLabel: "A", Goal: "g", RepoDir: dir})
	for _, forbidden := range []string{
		"top-secret", "API_KEY=top-secret", "apps/x/.env", "config/secrets/id.pem",
		"sk-CANARY", "CANARY-token-value", "BEGIN PRIVATE KEY",
	} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("handoff must not contain %q:\n%s", forbidden, out)
		}
	}
	if !strings.Contains(out, "notes.txt") {
		t.Fatalf("untracked non-secret file should be listed:\n%s", out)
	}
	if !strings.Contains(out, "[redacted]") && !strings.Contains(out, "pkg/auth.go") {
		t.Fatalf("expected scrubbed diff for pkg/auth.go:\n%s", out)
	}
}

func TestBuildHandoffNoRepo(t *testing.T) {
	out := Build(context.Background(), nil, Params{FromLabel: "A", Goal: "only goal"})
	if !strings.Contains(out, "only goal") || strings.Contains(out, "Diff stat") {
		t.Fatalf("unexpected handoff: %q", out)
	}
}
