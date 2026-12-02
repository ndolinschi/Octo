package changes

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func TestChangesWalkSkipsProtectedDir(t *testing.T) {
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
				if err := os.WriteFile(filepath.Join(data, secret), []byte("secret\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(root, "visible.txt"), []byte("ok\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if withGit {
				if _, err := exec.LookPath("git"); err != nil {
					t.Skip("git not available")
				}
				cmd := exec.Command("git", "init", "-b", "main")
				cmd.Dir = root
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("git init: %v\n%s", err, out)
				}
			}
			local.ProtectDir(data)

			got, _ := list(ctx, root)
			if _, ok := got["visible.txt"]; !ok {
				t.Fatalf("list missed visible.txt: %v", got)
			}
			for p := range got {
				if strings.Contains(p, "octo-data") || strings.Contains(p, "api-token") || strings.Contains(p, "harness.env") {
					t.Fatalf("changes.list leaked protected path %q (all=%v)", p, got)
				}
			}
		})
	}
}
