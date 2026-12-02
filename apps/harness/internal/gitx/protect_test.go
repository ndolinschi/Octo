package gitx_test

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/gitx"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func TestCarryWorkingTreeChangesSkipsProtectedAndDstAndRefusesSymlinkDst(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	ctx := context.Background()
	repo := t.TempDir()
	mustGit := func(args ...string) {
		t.Helper()
		if _, err := gitx.Run(ctx, repo, args...); err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
	}
	mustGit("init", "-b", "main")
	mustGit("config", "user.name", "Test")
	mustGit("config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(repo, "tracked.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit("add", "tracked.txt")
	mustGit("commit", "-m", "init")
	commit, err := gitx.HeadCommit(ctx, repo)
	if err != nil {
		t.Fatal(err)
	}

	// Put a protected data dir AND the destination worktree inside repo (like $HOME as a git repo).
	dataDir := filepath.Join(repo, "octo-data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"api-token", "harness.env"} {
		if err := os.WriteFile(filepath.Join(dataDir, secret), []byte("secret-value\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	local.ProtectDir(dataDir)

	if err := os.WriteFile(filepath.Join(repo, "normal.txt"), []byte("carry me\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	wt := filepath.Join(dataDir, "projects", "prj_1", "worktrees", "wrk_1", "home")
	if err := gitx.WorktreeAddBranch(ctx, repo, wt, "octo/carry-protect", commit); err != nil {
		t.Fatalf("WorktreeAddBranch: %v", err)
	}
	t.Cleanup(func() { _ = gitx.WorktreeRemove(ctx, repo, wt) })

	if err := gitx.CarryWorkingTreeChanges(ctx, repo, wt); err != nil {
		t.Fatalf("CarryWorkingTreeChanges: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(wt, "normal.txt")); err != nil || string(got) != "carry me\n" {
		t.Fatalf("normal.txt = %q, %v", got, err)
	}
	for _, forbidden := range []string{
		filepath.Join(wt, "octo-data", "api-token"),
		filepath.Join(wt, "octo-data", "harness.env"),
		filepath.Join(wt, "octo-data", "projects", "prj_1", "worktrees", "wrk_1", "home", "tracked.txt"),
	} {
		if _, err := os.Lstat(forbidden); !os.IsNotExist(err) {
			t.Fatalf("CarryWorkingTreeChanges leaked %s into worktree (err=%v)", forbidden, err)
		}
	}

	// Unprotected dstWorktree nested directly inside srcRepo must also be skipped (no recursive self-copy).
	nestedWT := filepath.Join(repo, "nested-wt")
	if err := gitx.WorktreeAddBranch(ctx, repo, nestedWT, "octo/carry-nested", commit); err != nil {
		t.Fatalf("WorktreeAddBranch nested: %v", err)
	}
	t.Cleanup(func() { _ = gitx.WorktreeRemove(ctx, repo, nestedWT) })
	if err := gitx.CarryWorkingTreeChanges(ctx, repo, nestedWT); err != nil {
		t.Fatalf("CarryWorkingTreeChanges nested: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(nestedWT, "nested-wt")); !os.IsNotExist(err) {
		t.Fatalf("CarryWorkingTreeChanges copied dstWorktree into itself (err=%v)", err)
	}

	// Symlink destination inside dstWorktree must be refused and outside target untouched.
	outside := t.TempDir()
	wtSym := filepath.Join(t.TempDir(), "wt-sym")
	if err := gitx.WorktreeAddBranch(ctx, repo, wtSym, "octo/carry-symlink", commit); err != nil {
		t.Fatalf("WorktreeAddBranch sym: %v", err)
	}
	t.Cleanup(func() { _ = gitx.WorktreeRemove(ctx, repo, wtSym) })
	if err := os.Symlink(outside, filepath.Join(wtSym, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, "escape"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "escape", "pwned.txt"), []byte("bad\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	err = gitx.CarryWorkingTreeChanges(ctx, repo, wtSym)
	if err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("CarryWorkingTreeChanges symlink dst = %v, want symlink refusal", err)
	}
	if _, err := os.Lstat(filepath.Join(outside, "pwned.txt")); !os.IsNotExist(err) {
		t.Fatalf("CarryWorkingTreeChanges wrote through symlink into outside dir")
	}
}
