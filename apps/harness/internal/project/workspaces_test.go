package project

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
}

func TestMoveSessionToWorktreeDeduplicatesRepoSymlinksAndClearsACPSession(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	// Create one git repo with two subdirs and access it through a symlinked path
	// (reproduces macOS /var -> /private/var symlinked roots).
	realBase := t.TempDir()
	repo := filepath.Join(realBase, "mono")
	apiDir := filepath.Join(repo, "apps", "api")
	webDir := filepath.Join(repo, "apps", "web")
	for _, d := range []string{apiDir, webDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(apiDir, "main.go"), []byte("package api\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.ts"), []byte("export {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "init")

	linkBase := t.TempDir()
	repoLink := filepath.Join(linkBase, "mono-link")
	if err := os.Symlink(repo, repoLink); err != nil {
		t.Fatal(err)
	}

	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
	})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })

	svc := NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 1})
	name := "mono"
	folders := []FolderInput{
		{Label: "api", Path: filepath.Join(repoLink, "apps", "api")},
		{Label: "web", Path: filepath.Join(repoLink, "apps", "web")},
	}
	proj, err := svc.Create(ctx, Input{Name: &name, Folders: &folders})
	if err != nil {
		t.Fatalf("create project: %v", err)
	}

	db, err := store.Get(ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	sid, err := db.DefaultSessionID(ctx)
	if err != nil {
		t.Fatal(err)
	}
	info, err := db.SessionInfoOf(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	// Seed a persisted ACP session on the root agent before moving to worktree.
	if err := db.SaveACPSession(ctx, projectstore.ACPSession{
		AgentID: info.RootAgentID, PluginAgent: "claude-code", SessionID: "acp_old_123",
	}); err != nil {
		t.Fatal(err)
	}

	carry := false
	res, err := svc.MoveSessionToWorktree(ctx, proj.ID, sid, MoveWorktreeInput{
		Branch:       "octo/test-dedup",
		CarryChanges: &carry,
	})
	if err != nil {
		t.Fatalf("MoveSessionToWorktree: %v", err)
	}
	if len(res.Workspace.Folders) != 2 {
		t.Fatalf("expected 2 workspace folders, got %+v", res.Workspace.Folders)
	}
	byLabel := map[string]projectstore.WorkspaceFolder{}
	for _, wf := range res.Workspace.Folders {
		byLabel[wf.FolderLabel] = wf
	}
	apiWT := byLabel["api"].Path
	webWT := byLabel["web"].Path
	if !filepath.IsAbs(apiWT) || filepath.Base(apiWT) != "api" || filepath.Base(filepath.Dir(apiWT)) != "apps" {
		t.Fatalf("api worktree path did not preserve subdir offset: %q", apiWT)
	}
	if !filepath.IsAbs(webWT) || filepath.Base(webWT) != "web" || filepath.Base(filepath.Dir(webWT)) != "apps" {
		t.Fatalf("web worktree path did not preserve subdir offset: %q", webWT)
	}
	// Both folders must share the single deduplicated worktree root.
	if filepath.Dir(filepath.Dir(apiWT)) != filepath.Dir(filepath.Dir(webWT)) {
		t.Fatalf("expected deduplicated single worktree root, got api=%q web=%q", apiWT, webWT)
	}
	if _, err := os.Stat(filepath.Join(apiWT, "main.go")); err != nil {
		t.Fatalf("missing api file in worktree: %v", err)
	}
	if _, err := os.Stat(filepath.Join(webWT, "index.ts")); err != nil {
		t.Fatalf("missing web file in worktree: %v", err)
	}

	// Persisted ACP session must be cleared so the next turn opens a fresh session in the worktree cwd.
	if got, ok, err := db.ACPSession(ctx, info.RootAgentID); err != nil || ok {
		t.Fatalf("ACPSession after MoveSessionToWorktree = (%+v, ok=%v, err=%v), want cleared", got, ok, err)
	}

	// Deleting the worktree directory makes PostSessionMessage fail fast with 409 workspace_missing.
	wtRoot := filepath.Dir(filepath.Dir(apiWT))
	if err := os.RemoveAll(wtRoot); err != nil {
		t.Fatal(err)
	}
	_, _, err = svc.PostSessionMessage(ctx, proj.ID, sid, "hello", nil, nil)
	var pe *Error
	if !errors.As(err, &pe) || pe.Kind != KindConflict || pe.Code != usererr.CodeWorkspaceMissing {
		t.Fatalf("PostSessionMessage with missing worktree = %v, want 409 workspace_missing", err)
	}
}
