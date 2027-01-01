package local_test

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func TestResolveWritableObserverGitAndProtected(t *testing.T) {
	var n atomic.Int32
	local.SetBoundaryObserver(func(_, _ string, _ string, err error) {
		if err != nil {
			n.Add(1)
		}
	})
	root := t.TempDir()
	data := filepath.Join(root, "octo-data")
	if err := os.MkdirAll(filepath.Join(root, ".git", "hooks"), 0o755); err != nil {
		t.Fatal(err)
	}
	local.ProtectDir(data)
	if err := os.MkdirAll(filepath.Join(data, "secret"), 0o700); err != nil {
		t.Fatal(err)
	}
	before := n.Load()
	if _, err := local.ResolveWritable(root, ".git/config"); err == nil {
		t.Fatal("expected git denial")
	}
	if err := os.WriteFile(filepath.Join(data, "api-token"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := local.ResolveWritable(root, filepath.Join("octo-data", "api-token")); err == nil {
		t.Fatal("expected protected denial")
	}
	if got := n.Load() - before; got != 2 {
		t.Fatalf("observer calls = %d, want 2", got)
	}
}
