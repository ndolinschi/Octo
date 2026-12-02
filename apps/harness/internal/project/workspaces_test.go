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

func TestResolveFoldersRejectsTraversalAndReservedLabels(t *testing.T) {
	dir := t.TempDir()
	badLabels := []string{
		"../escape",
		"a/b",
		`a\b`,
		"@review",
		".",
		"..",
		"   ",
		" leading",
		"trailing ",
		"bad\nname",
		"bad\x00name",
	}
	for _, label := range badLabels {
		_, err := resolveFolders([]FolderInput{{Path: dir, Label: label}})
		var pe *Error
		if !errors.As(err, &pe) || pe.Kind != KindInvalid || pe.Code != "invalid_request" || pe.User == nil {
			t.Errorf("resolveFolders(label=%q) = %v, want invalid_request usererr", label, err)
		}
	}

	// Root "/" fallback must not produce "/" as a folder label.
	got, err := resolveFolders([]FolderInput{{Path: "/"}})
	if err != nil {
		t.Fatalf("resolveFolders(/): %v", err)
	}
	if len(got) != 1 || !validFolderLabel(got[0].Label) || got[0].Label == "/" {
		t.Fatalf("resolveFolders(/) label = %+v, want safe fallback", got)
	}

	// Normal labels (including internal spaces) remain valid.
	got, err = resolveFolders([]FolderInput{{Path: dir, Label: "My App"}})
	if err != nil || len(got) != 1 || got[0].Label != "My App" {
		t.Fatalf("resolveFolders(My App) = %+v, %v", got, err)
	}
}

func TestCreateWorktreeRejectsTraversalLabelAndRollsBackBranch(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	repo1 := filepath.Join(t.TempDir(), "repo1")
	repo2 := filepath.Join(t.TempDir(), "repo2")
	for _, repo := range []string{repo1, repo2} {
		if err := os.MkdirAll(repo, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("v1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		runGit(t, repo, "init", "-b", "main")
		runGit(t, repo, "add", ".")
		runGit(t, repo, "commit", "-m", "init")
	}

	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
	})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 1})

	name := "wt-rollback"
	folders := []FolderInput{{Label: "repo1", Path: repo1}}
	proj, err := svc.Create(ctx, Input{Name: &name, Folders: &folders})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	db, err := store.Get(ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Direct call with a traversal label must be rejected before creating any worktree or branch.
	_, err = svc.createWorktreeForProject(ctx, db, []projectstore.Folder{
		{ID: "fld_bad", Label: "../escape", Path: repo1},
	}, "octo/should-not-exist", "", false)
	var pe *Error
	if !errors.As(err, &pe) || pe.Kind != KindInvalid || pe.Code != "invalid_request" {
		t.Fatalf("createWorktreeForProject traversal = %v, want invalid_request", err)
	}
	if out, _ := exec.Command("git", "-C", repo1, "branch", "--list", "octo/should-not-exist").Output(); len(out) != 0 {
		t.Fatalf("branch created despite traversal label: %q", out)
	}

	// 2. When a second folder fails setup (already existing branch in repo2), repo1's newly created branch is rolled back.
	const rollbackBranch = "octo/rollback-check"
	runGit(t, repo2, "branch", rollbackBranch)
	_, err = svc.createWorktreeForProject(ctx, db, []projectstore.Folder{
		{ID: "fld_1", Label: "repo1", Path: repo1},
		{ID: "fld_2", Label: "repo2", Path: repo2},
	}, rollbackBranch, "", false)
	if err == nil {
		t.Fatal("expected createWorktreeForProject to fail when branch already exists in repo2")
	}
	if out, _ := exec.Command("git", "-C", repo1, "branch", "--list", rollbackBranch).Output(); len(out) != 0 {
		t.Fatalf("rollback left newly created branch in repo1: %q", out)
	}
	// Pre-existing branch in repo2 must NOT be deleted by rollback.
	if out, _ := exec.Command("git", "-C", repo2, "branch", "--list", rollbackBranch).Output(); len(out) == 0 {
		t.Fatal("rollback deleted pre-existing branch in repo2")
	}
}

func TestGlobalUsageSkipsUnavailableProjectDB(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	notes := NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		BuiltinUnavailable: config.NoBuiltinLoopMessage,
	})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 1})

	n1, n2 := "healthy", "corrupt"
	p1, err := svc.Create(ctx, Input{Name: &n1})
	if err != nil {
		t.Fatal(err)
	}
	p2, err := svc.Create(ctx, Input{Name: &n2})
	if err != nil {
		t.Fatal(err)
	}
	// Close and reopen store after corrupting p2's SQLite file so p2 fails to open.
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	badDBPath := filepath.Join(dataDir, "projects", p2.ID, "project.sqlite")
	if err := os.WriteFile(badDBPath, []byte("not a valid sqlite database"), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err = projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	svc = NewService(store, hub, orch, Defaults{Models: config.BuiltinModels(), MaxDepth: 1})

	// Global usage must succeed despite p2 being corrupt.
	if _, err := svc.Usage(ctx, UsageQuery{}); err != nil {
		t.Fatalf("global Usage failed with corrupt project DB: %v", err)
	}
	// Single-project query for p1 still succeeds.
	if _, err := svc.Usage(ctx, UsageQuery{ProjectID: p1.ID}); err != nil {
		t.Fatalf("Usage(healthy) failed: %v", err)
	}
	// Single-project query for corrupt p2 still returns an error.
	if _, err := svc.Usage(ctx, UsageQuery{ProjectID: p2.ID}); err == nil {
		t.Fatal("Usage(corrupt) succeeded, want error")
	}
}
