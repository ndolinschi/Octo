package local

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

const secretToken = "tok-0123456789abcdef-secret"

// A project folder that contains the data directory (a folder picked as $HOME,
// say) must not reach the API token through the file tools.
func TestProtectedDataDirIsClosedToTheFileTools(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "api-token"), []byte(secretToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "ok.txt"), []byte("needle "+secretToken+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(data, filepath.Join(root, "via-link")); err != nil {
		t.Fatal(err)
	}
	ProtectDir(data)

	for _, rel := range []string{"data", "data/api-token", "via-link/api-token", "via-link", "data/../data/api-token"} {
		if _, err := Resolve(root, rel); err == nil || !strings.Contains(err.Error(), "data directory") {
			t.Errorf("Resolve(%q) = %v, want a refusal naming the data directory", rel, err)
		}
	}
	if _, err := Resolve(root, "ok.txt"); err != nil {
		t.Errorf("an ordinary file is refused: %v", err)
	}

	reg := tools.NewRegistry()
	if err := Register(reg, root); err != nil {
		t.Fatal(err)
	}
	read, _ := reg.Get("read_file")
	for _, path := range []string{"data/api-token", "via-link/api-token"} {
		out, isErr, _ := read.Handle(context.Background(), json.RawMessage(`{"path":"`+path+`"}`))
		if !isErr || strings.Contains(out, secretToken) {
			t.Errorf("read_file %s = %q (error %v)", path, out, isErr)
		}
	}
	write, _ := reg.Get("write_file")
	if out, isErr, _ := write.Handle(context.Background(), json.RawMessage(`{"path":"data/api-token","content":"x"}`)); !isErr {
		t.Errorf("write_file into the data directory succeeded: %s", out)
	}
	// search_files over the folder finds the ordinary file and never enters the data directory.
	if err := os.WriteFile(filepath.Join(data, "other.txt"), []byte("needle "+secretToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sreg := tools.NewRegistry()
	if err := RegisterRoots(sreg, []Root{{Label: "w", Path: root}}, ToolSearchFiles); err != nil {
		t.Fatal(err)
	}
	search, _ := sreg.Get(ToolSearchFiles)
	out, isErr, _ := search.Handle(context.Background(), json.RawMessage(`{"pattern":"needle"}`))
	if isErr || !strings.Contains(out, "ok.txt") || strings.Contains(out, "other.txt") || strings.Contains(out, "api-token") {
		t.Errorf("search_files = %q (error %v)", out, isErr)
	}
}

// What the protection does not cover, stated as a test so a change shows: the
// bash tool is a real shell with the harness's privileges, and the data
// directory is an ordinary directory to it.
func TestBashIsNotConfinedToTheDataDir(t *testing.T) {
	data := t.TempDir()
	if err := os.WriteFile(filepath.Join(data, "api-token"), []byte(secretToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ProtectDir(data)
	workspace := t.TempDir()
	reg := tools.NewRegistry()
	if err := Register(reg, workspace); err != nil {
		t.Fatal(err)
	}
	bash, _ := reg.Get("bash")
	input, _ := json.Marshal(map[string]string{"command": "cat " + filepath.Join(data, "api-token")})
	out, isErr, _ := bash.Handle(context.Background(), input)
	if isErr || !strings.Contains(out, secretToken) {
		t.Fatalf("bash could not read the file (%q, error %v): the residual risk in the docs is out of date", out, isErr)
	}
}

func TestProtectedDataDirAllowsManagedWorktreesAndReviewCheckouts(t *testing.T) {
	home := t.TempDir()
	data := filepath.Join(home, "octo-data")
	projDir := filepath.Join(data, "projects", "prj_1")
	wt1 := filepath.Join(projDir, "worktrees", "wrk_1", "app")
	wt1Sub := filepath.Join(wt1, "pkg", "sub")
	wt2 := filepath.Join(projDir, "worktrees", "wrk_2", "app")
	revDir := filepath.Join(projDir, "review", "rev_1")

	for _, dir := range []string{wt1Sub, wt2, revDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(data, "api-token"), []byte(secretToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "project.sqlite"), []byte("sqlite-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt1, "main.go"), []byte("package main // needle-wt1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt1Sub, "helper.go"), []byte("package sub // needle-sub\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt2, "sibling.txt"), []byte("sibling-secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(revDir, "diff.go"), []byte("package rev // needle-rev\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Symlinks inside wt1 and revDir attempting to escape to protected files or sibling worktrees.
	for name, target := range map[string]string{
		"link-token":   filepath.Join(data, "api-token"),
		"link-db":      filepath.Join(projDir, "project.sqlite"),
		"link-sibling": filepath.Join(wt2, "sibling.txt"),
	} {
		if err := os.Symlink(target, filepath.Join(wt1, name)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(revDir, name)); err != nil {
			t.Fatal(err)
		}
	}

	ProtectDir(data)

	// 1. Outside roots ($HOME, <DataDir>, <DataDir>/projects/<pid>, intermediate worktrees/review dirs)
	// MUST remain completely blocked from api-token, project.sqlite, and worktrees.
	blockedCases := []struct {
		root string
		rel  string
	}{
		{home, "octo-data/api-token"},
		{home, "octo-data/projects/prj_1/project.sqlite"},
		{home, "octo-data/projects/prj_1/worktrees/wrk_1/app/main.go"},
		{home, "octo-data/projects/prj_1/review/rev_1/diff.go"},
		{data, "api-token"},
		{data, "projects/prj_1/project.sqlite"},
		{data, "projects/prj_1/worktrees/wrk_1/app/main.go"},
		{projDir, "project.sqlite"},
		{projDir, "worktrees/wrk_1/app/main.go"},
		{projDir, "review/rev_1/diff.go"},
		{filepath.Join(projDir, "worktrees", "wrk_1"), "app/main.go"},
		{filepath.Join(projDir, "review"), "rev_1/diff.go"},
	}
	for _, tc := range blockedCases {
		if _, err := Resolve(tc.root, tc.rel); err == nil || !strings.Contains(err.Error(), "data directory") {
			t.Errorf("Resolve(%q, %q) = %v, want ErrProtectedDir", tc.root, tc.rel, err)
		}
	}

	// 2. Managed worktree root CAN resolve, write, read, and search inside itself (including subdirs).
	if _, err := Resolve(wt1, "main.go"); err != nil {
		t.Fatalf("Resolve(wt1, main.go) failed: %v", err)
	}
	if _, err := ResolveWritable(wt1, "created.txt"); err != nil {
		t.Fatalf("ResolveWritable(wt1, created.txt) failed: %v", err)
	}
	if _, err := Resolve(wt1Sub, "helper.go"); err != nil {
		t.Fatalf("Resolve(wt1Sub, helper.go) failed: %v", err)
	}

	reg := tools.NewRegistry()
	if err := RegisterRoots(reg, []Root{{Label: "app", Path: wt1}}, ToolReadFile, ToolWriteFile, ToolSearchFiles); err != nil {
		t.Fatal(err)
	}
	writeTool, _ := reg.Get(ToolWriteFile)
	if out, isErr, _ := writeTool.Handle(context.Background(), json.RawMessage(`{"path":"newdir/created.txt","content":"needle-created\n"}`)); isErr {
		t.Fatalf("write_file inside worktree failed: %s", out)
	}
	readTool, _ := reg.Get(ToolReadFile)
	if out, isErr, _ := readTool.Handle(context.Background(), json.RawMessage(`{"path":"newdir/created.txt"}`)); isErr || !strings.Contains(out, "needle-created") {
		t.Fatalf("read_file inside worktree = %q (err=%v)", out, isErr)
	}
	searchTool, _ := reg.Get(ToolSearchFiles)
	out, isErr, _ := searchTool.Handle(context.Background(), json.RawMessage(`{"pattern":"needle"}`))
	if isErr || !strings.Contains(out, "main.go") || !strings.Contains(out, "pkg/sub/helper.go") || !strings.Contains(out, "newdir/created.txt") {
		t.Fatalf("search_files inside worktree = %q (err=%v)", out, isErr)
	}

	// 3. Managed worktree root CANNOT escape via .. or symlinks to project.sqlite, sibling worktrees, or api-token.
	for _, rel := range []string{
		"../../../project.sqlite",
		"../../../../../api-token",
		"../../wrk_2/app/sibling.txt",
		"link-token",
		"link-db",
		"link-sibling",
	} {
		if _, err := Resolve(wt1, rel); err == nil {
			t.Errorf("Resolve(wt1, %q) succeeded, want refusal", rel)
		}
	}

	// 4. Managed review checkout root CAN resolve/read/search inside itself and CANNOT escape.
	if _, err := Resolve(revDir, "diff.go"); err != nil {
		t.Fatalf("Resolve(revDir, diff.go) failed: %v", err)
	}
	revReg := tools.NewRegistry()
	if err := RegisterRoots(revReg, []Root{{Label: "@review", Path: revDir}}, ToolReadFile, ToolSearchFiles); err != nil {
		t.Fatal(err)
	}
	revRead, _ := revReg.Get(ToolReadFile)
	if out, isErr, _ := revRead.Handle(context.Background(), json.RawMessage(`{"path":"diff.go"}`)); isErr || !strings.Contains(out, "needle-rev") {
		t.Fatalf("read_file inside review checkout = %q (err=%v)", out, isErr)
	}
	revSearch, _ := revReg.Get(ToolSearchFiles)
	if out, isErr, _ := revSearch.Handle(context.Background(), json.RawMessage(`{"pattern":"needle-rev"}`)); isErr || !strings.Contains(out, "diff.go") {
		t.Fatalf("search_files inside review checkout = %q (err=%v)", out, isErr)
	}
	for _, rel := range []string{"../../project.sqlite", "../../../../api-token", "link-token", "link-db", "link-sibling"} {
		if _, err := Resolve(revDir, rel); err == nil {
			t.Errorf("Resolve(revDir, %q) succeeded, want refusal", rel)
		}
	}
}

func TestGlobFilesSkipsProtectedDir(t *testing.T) {
	ctx := context.Background()
	for _, withGit := range []bool{false, true} {
		name := "plain"
		if withGit {
			name = "git"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			data := filepath.Join(root, "octo-data")
			if err := os.MkdirAll(data, 0o700); err != nil {
				t.Fatal(err)
			}
			for _, secret := range []string{"api-token", "harness.env"} {
				if err := os.WriteFile(filepath.Join(data, secret), []byte(secretToken+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(root, "ok.txt"), []byte("hello\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if withGit {
				if _, err := runGitForTest(root, "init", "-b", "main"); err != nil {
					t.Skip("git not available")
				}
			}
			ProtectDir(data)

			got, _, err := GlobFiles(ctx, root, root, "**/*", 100)
			if err != nil {
				t.Fatalf("GlobFiles: %v", err)
			}
			foundOK := false
			for _, f := range got {
				if f == "ok.txt" {
					foundOK = true
				}
				if strings.Contains(f, "api-token") || strings.Contains(f, "harness.env") || strings.HasPrefix(f, "octo-data/") {
					t.Fatalf("GlobFiles leaked protected file %q (all=%v)", f, got)
				}
			}
			if !foundOK {
				t.Fatalf("GlobFiles missed ok.txt: %v", got)
			}
		})
	}
}

func runGitForTest(dir string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	return cmd.CombinedOutput()
}
