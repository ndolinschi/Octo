package project

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func TestFilesInWorkspaceResolvesWorktreeAndFallsBackForUnmappedFolder(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	sharedRepo := filepath.Join(t.TempDir(), "repo")
	sharedDocs := filepath.Join(t.TempDir(), "docs")
	worktreeRepo := filepath.Join(t.TempDir(), "worktree-repo")
	for _, dir := range []string{sharedRepo, sharedDocs, worktreeRepo} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.WriteFile(filepath.Join(sharedRepo, "hello.txt"), []byte("shared"), 0o644); err != nil {
		t.Fatalf("write shared repo file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(worktreeRepo, "hello.txt"), []byte("worktree"), 0o644); err != nil {
		t.Fatalf("write worktree repo file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(worktreeRepo, "only-in-wt.txt"), []byte("wt-only"), 0o644); err != nil {
		t.Fatalf("write worktree-only file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sharedDocs, "notes.txt"), []byte("shared-docs"), 0o644); err != nil {
		t.Fatalf("write shared docs file: %v", err)
	}

	db, err := store.Create(ctx, projectstore.NewProject{
		Name: "wt-files",
		Folders: []projectstore.Folder{
			{Label: "repo", Path: sharedRepo},
			{Label: "docs", Path: sharedDocs},
		},
	})
	if err != nil {
		t.Fatalf("create project: %v", err)
	}
	folders, err := db.Folders(ctx)
	if err != nil {
		t.Fatalf("folders: %v", err)
	}
	var repoID string
	for _, fo := range folders {
		if fo.Label == "repo" {
			repoID = fo.ID
		}
	}
	if repoID == "" {
		t.Fatal("missing repo folder id")
	}

	// Only "repo" has a worktree checkout row; "docs" is intentionally unmapped
	// (like a non-git folder or a folder added after the worktree was created).
	ws, err := db.CreateWorktreeWorkspace(ctx, projectstore.Workspace{
		ID:    "wrk_test1",
		Kind:  "worktree",
		Title: "feature",
		State: "ready",
	}, []projectstore.WorkspaceFolder{
		{
			WorkspaceID: "wrk_test1",
			FolderID:    repoID,
			FolderLabel: "repo",
			Path:        worktreeRepo,
		},
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	filesSvc := NewFiles(store, events.NewHub())
	pid := db.ID()

	// 1. Mapped folder reads from the worktree checkout.
	fc, err := filesSvc.ReadInWorkspace(ctx, pid, "repo", "hello.txt", ws.ID)
	if err != nil {
		t.Fatalf("read worktree file: %v", err)
	}
	if fc.Content != "worktree" {
		t.Fatalf("expected worktree content, got %q", fc.Content)
	}
	fcOnly, err := filesSvc.ReadInWorkspace(ctx, pid, "repo", "only-in-wt.txt", ws.ID)
	if err != nil {
		t.Fatalf("read worktree-only file: %v", err)
	}
	if fcOnly.Content != "wt-only" {
		t.Fatalf("expected wt-only content, got %q", fcOnly.Content)
	}

	// 2. Unmapped folder on a valid workspace falls back to the project's base folder.
	fcDocs, err := filesSvc.ReadInWorkspace(ctx, pid, "docs", "notes.txt", ws.ID)
	if err != nil {
		t.Fatalf("read unmapped folder in worktree workspace: %v", err)
	}
	if fcDocs.Content != "shared-docs" {
		t.Fatalf("expected shared-docs content, got %q", fcDocs.Content)
	}
	entries, err := filesSvc.ListInWorkspace(ctx, pid, "docs", "", ws.ID)
	if err != nil {
		t.Fatalf("list unmapped folder in worktree workspace: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "notes.txt" {
		t.Fatalf("unexpected docs entries: %+v", entries)
	}

	// 3. SearchInWorkspace uses worktree checkout for mapped folders and falls back for unmapped folders.
	hits, err := filesSvc.SearchInWorkspace(ctx, pid, "only-in-wt", "name", ws.ID, 10)
	if err != nil {
		t.Fatalf("search worktree workspace: %v", err)
	}
	if len(hits) != 1 || hits[0].Folder != "repo" || hits[0].Path != "only-in-wt.txt" {
		t.Fatalf("unexpected worktree search hits: %+v", hits)
	}
	docHits, err := filesSvc.SearchInWorkspace(ctx, pid, "notes", "name", ws.ID, 10)
	if err != nil {
		t.Fatalf("search unmapped folder in worktree workspace: %v", err)
	}
	if len(docHits) != 1 || docHits[0].Folder != "docs" || docHits[0].Path != "notes.txt" {
		t.Fatalf("unexpected fallback search hits: %+v", docHits)
	}

	// 4. resolveWorkspaceFolder (used by RevertChange) resolves mapped worktree and unmapped fallback consistently.
	if got, err := resolveWorkspaceFolder(ctx, db, "repo", ws.ID, false); err != nil || got != worktreeRepo {
		t.Fatalf("resolveWorkspaceFolder(repo, ws) = (%q, %v), want %q", got, err, worktreeRepo)
	}
	if got, err := resolveWorkspaceFolder(ctx, db, "docs", ws.ID, false); err != nil || got != sharedDocs {
		t.Fatalf("resolveWorkspaceFolder(docs, ws) = (%q, %v), want %q", got, err, sharedDocs)
	}

	// 5. Unknown workspace fails with workspace_not_found (both read and search).
	_, err = filesSvc.ReadInWorkspace(ctx, pid, "docs", "notes.txt", "wrk_missing")
	var pe *Error
	if !errors.As(err, &pe) || pe.Code != usererr.CodeWorkspaceNotFound {
		t.Fatalf("expected workspace_not_found error for unknown workspace, got %v", err)
	}
	_, err = filesSvc.SearchInWorkspace(ctx, pid, "notes", "name", "wrk_missing", 10)
	if !errors.As(err, &pe) || pe.Code != usererr.CodeWorkspaceNotFound {
		t.Fatalf("expected workspace_not_found error for SearchInWorkspace unknown workspace, got %v", err)
	}
}

func TestFilesInWorkspaceUnderProtectedDataDir(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	// Production enables ProtectDir(dataDir) in serve.go:522.
	local.ProtectDir(dataDir)

	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	sharedRepo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(sharedRepo, 0o755); err != nil {
		t.Fatalf("mkdir sharedRepo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sharedRepo, "hello.txt"), []byte("shared"), 0o644); err != nil {
		t.Fatalf("write shared file: %v", err)
	}

	db, err := store.Create(ctx, projectstore.NewProject{
		Name:    "protected-wt",
		Folders: []projectstore.Folder{{Label: "repo", Path: sharedRepo}},
	})
	if err != nil {
		t.Fatalf("create project: %v", err)
	}
	folders, err := db.Folders(ctx)
	if err != nil {
		t.Fatalf("folders: %v", err)
	}
	repoID := folders[0].ID

	// Real worktree path sits inside <dataDir>/projects/<pid>/worktrees/<wid>/<label>.
	worktreeRepo := filepath.Join(db.Dir(), "worktrees", "wrk_real1", "repo")
	if err := os.MkdirAll(worktreeRepo, 0o755); err != nil {
		t.Fatalf("mkdir worktreeRepo: %v", err)
	}
	if err := os.WriteFile(filepath.Join(worktreeRepo, "hello.txt"), []byte("from-real-worktree"), 0o644); err != nil {
		t.Fatalf("write worktree file: %v", err)
	}

	ws, err := db.CreateWorktreeWorkspace(ctx, projectstore.Workspace{
		ID:    "wrk_real1",
		Kind:  "worktree",
		Title: "feature",
		State: "ready",
	}, []projectstore.WorkspaceFolder{
		{
			WorkspaceID: "wrk_real1",
			FolderID:    repoID,
			FolderLabel: "repo",
			Path:        worktreeRepo,
		},
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	filesSvc := NewFiles(store, events.NewHub())
	pid := db.ID()

	// 1. Read, list, write, and search work inside the protected dataDir's managed worktree.
	fc, err := filesSvc.ReadInWorkspace(ctx, pid, "repo", "hello.txt", ws.ID)
	if err != nil || fc.Content != "from-real-worktree" {
		t.Fatalf("ReadInWorkspace = (%+v, %v), want from-real-worktree", fc, err)
	}
	if _, err := filesSvc.WriteInWorkspace(ctx, pid, "repo", "created.txt", "new-content", nil, ws.ID); err != nil {
		t.Fatalf("WriteInWorkspace in protected worktree failed: %v", err)
	}
	entries, err := filesSvc.ListInWorkspace(ctx, pid, "repo", "", ws.ID)
	if err != nil || len(entries) != 2 {
		t.Fatalf("ListInWorkspace = (%+v, %v), want 2 entries", entries, err)
	}
	hits, err := filesSvc.SearchInWorkspace(ctx, pid, "new-content", "content", ws.ID, 10)
	if err != nil || len(hits) != 1 || hits[0].Path != "created.txt" {
		t.Fatalf("SearchInWorkspace = (%+v, %v), want created.txt", hits, err)
	}

	// 2. Removing the worktree directory on disk returns workspace_missing (409).
	if err := os.RemoveAll(worktreeRepo); err != nil {
		t.Fatalf("remove worktreeRepo: %v", err)
	}
	_, err = filesSvc.ReadInWorkspace(ctx, pid, "repo", "hello.txt", ws.ID)
	var pe *Error
	if !errors.As(err, &pe) || pe.Kind != KindConflict || pe.Code != usererr.CodeWorkspaceMissing {
		t.Fatalf("expected 409 workspace_missing for deleted worktree dir, got %v", err)
	}

	// 3. Unknown workspace returns workspace_not_found (404).
	_, err = filesSvc.ListInWorkspace(ctx, pid, "repo", "", "wrk_does_not_exist")
	if !errors.As(err, &pe) || pe.Kind != KindNotFound || pe.Code != usererr.CodeWorkspaceNotFound {
		t.Fatalf("expected 404 workspace_not_found for unknown workspace, got %v", err)
	}
}
