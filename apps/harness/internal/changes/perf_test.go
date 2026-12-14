package changes

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func initGitRepo(t testing.TB, dir string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	run := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-q", "-b", "main")
	run("config", "commit.gpgsign", "false")
}

func gitRunTB(t testing.TB, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func TestGitLazyPreimageTracksEditsAndDeletesWithoutShadowCopy(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	initGitRepo(t, dir)
	for i := 0; i < 20; i++ {
		write(t, dir, fmt.Sprintf("pkg/file_%02d.go", i), fmt.Sprintf("package pkg\n// line %d\n", i))
	}
	gitRunTB(t, dir, "add", ".")
	gitRunTB(t, dir, "commit", "-q", "-m", "initial")

	tr, db, folders := newTracker(t, dir)
	tr.Begin(ctx, folders)

	// Clean tracked files must not be copied into shadow/ on Begin.
	if len(tr.shadowHave) != 0 {
		t.Fatalf("expected 0 shadow copies for clean git baseline, got %d", len(tr.shadowHave))
	}

	// Modify one tracked file, delete another, and commit mid-turn to prove gitRef stays pinned to baseline SHA.
	write(t, dir, "pkg/file_00.go", "package pkg\n// line 0\n// added line\n")
	if err := os.Remove(filepath.Join(dir, "pkg", "file_01.go")); err != nil {
		t.Fatal(err)
	}
	gitRunTB(t, dir, "add", "-A")
	gitRunTB(t, dir, "commit", "-q", "-m", "agent commit")

	got := byPath(tr.End(ctx, folders, Scope{TurnID: 11, AgentID: "ag", Source: SourceBash}))
	if len(got) != 2 {
		t.Fatalf("want 2 changes, got %d: %+v", len(got), got)
	}
	mod := got["pkg/file_00.go"]
	if mod.Kind != projectstore.ChangeModified || mod.Added == nil || *mod.Added != 1 || *mod.Removed != 0 {
		t.Fatalf("modified = %+v", mod)
	}
	if before, ok, err := db.Blob(ctx, *mod.BeforeHash); err != nil || !ok || before != "package pkg\n// line 0\n" {
		t.Fatalf("before blob = %q %v %v", before, ok, err)
	}
	del := got["pkg/file_01.go"]
	if del.Kind != projectstore.ChangeDeleted || del.Removed == nil || *del.Removed != 2 {
		t.Fatalf("deleted = %+v", del)
	}
}

func TestSummarizeMultiEditBatchAndMemoize(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	write(t, dir, "a.txt", "line1\nline2\n")
	tr, db, folders := newTracker(t, dir)
	tr.Begin(ctx, folders)
	write(t, dir, "a.txt", "line1\nline2\nline3\n")
	tr.End(ctx, folders, Scope{TurnID: 1, AgentID: "ag", Source: SourceBash})
	tr.Begin(ctx, folders)
	write(t, dir, "a.txt", "line1\nline2-mod\nline3\nline4\n")
	tr.End(ctx, folders, Scope{TurnID: 1, AgentID: "ag", Source: SourceBash})

	list, err := db.Changes(ctx, 1)
	if err != nil || len(list) != 2 {
		t.Fatalf("changes = %d %v", len(list), err)
	}
	// First call computes & caches; second call hits diffCountCache.
	for attempt := 0; attempt < 2; attempt++ {
		turns, err := Summarize(ctx, db, list)
		if err != nil || len(turns) != 1 || len(turns[0].Files) != 1 {
			t.Fatalf("attempt %d: turns = %+v %v", attempt, turns, err)
		}
		f := turns[0].Files[0]
		if f.Added == nil || f.Removed == nil || *f.Added != 3 || *f.Removed != 1 {
			t.Fatalf("attempt %d: counts = +%v/-%v, want +3/-1", attempt, f.Added, f.Removed)
		}
	}
}

func BenchmarkChangesWalkWithProtectDir(b *testing.B) {
	ctx := context.Background()
	dir := b.TempDir()
	dataDir := b.TempDir()
	local.ProtectDir(dataDir)
	initGitRepo(b, dir)

	for i := 0; i < 500; i++ {
		sub := fmt.Sprintf("pkg/mod_%02d", i%20)
		p := filepath.Join(dir, sub, fmt.Sprintf("file_%03d.go", i))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			b.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("package mod\nfunc F() int { return 42 }\n"), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	gitRunTB(b, dir, "add", ".")
	gitRunTB(b, dir, "commit", "-q", "-m", "seed")

	b.Run("list_git_500_files", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			files, _ := list(ctx, dir)
			if len(files) != 500 {
				b.Fatalf("len = %d, want 500", len(files))
			}
		}
	})

	b.Run("begin_cold_git_500_files", func(b *testing.B) {
		store, err := projectstore.Open(b.TempDir())
		if err != nil {
			b.Fatal(err)
		}
		b.Cleanup(func() { _ = store.Close() })
		db, err := store.Create(ctx, projectstore.NewProject{Name: "p", ModelsJSON: "{}", MaxDepth: 1})
		if err != nil {
			b.Fatal(err)
		}
		folders := []Folder{{Label: "ws", Path: dir}}
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			tr := NewTracker(db)
			tr.Begin(ctx, folders)
		}
	})
}
