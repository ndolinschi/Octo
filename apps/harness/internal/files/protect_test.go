package files

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func TestSearchAndListSkipProtectedDir(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "octo-data")
	nested := filepath.Join(root, "onlyparent", "octo-data-nested")
	for _, d := range []string{filepath.Join(data, "projects", "p1"), filepath.Join(nested, "inner")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	const secret = "tok-super-secret-value-999"
	for _, p := range []string{
		filepath.Join(data, "api-token"),
		filepath.Join(data, "harness.env"),
		filepath.Join(nested, "inner", "api-token"),
	} {
		if err := os.WriteFile(p, []byte("SECRET="+secret+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "visible.txt"), []byte("hello "+secret+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	local.ProtectDir(data)
	local.ProtectDir(nested)

	// Filename search must never return protected files.
	for _, q := range []string{"", "api-token", "harness.env"} {
		hits, err := Search(root, q, "name", 50)
		if err != nil {
			t.Fatalf("Search(name, %q): %v", q, err)
		}
		for _, h := range hits {
			if strings.Contains(h.Path, "octo-data") || strings.Contains(h.Path, "api-token") || strings.Contains(h.Path, "harness.env") {
				t.Fatalf("Search(name, %q) leaked protected path: %+v", q, h)
			}
		}
	}

	// Content search must find visible.txt and never leak files inside ProtectDir.
	contentHits, err := Search(root, secret, "content", 50)
	if err != nil {
		t.Fatalf("Search(content): %v", err)
	}
	if len(contentHits) != 1 || contentHits[0].Path != "visible.txt" {
		t.Fatalf("Search(content) = %+v, want only visible.txt", contentHits)
	}

	// List must omit protected dirs and chain() must not descend into a protected child dir.
	entries, err := List(root, "")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	for _, e := range entries {
		if e.Name == "octo-data" {
			t.Fatalf("List leaked protected directory: %+v", e)
		}
		if e.Name == "onlyparent" && len(e.Chain) > 0 {
			t.Fatalf("List chain descended into protected dir: %+v", e)
		}
	}
}
