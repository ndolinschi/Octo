package files_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/files"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

var benchProtectOnce sync.Once

func ensureBenchProtected() {
	benchProtectOnce.Do(func() {
		local.ProtectDir(filepath.Join(os.TempDir(), "octo-files-bench-protected-dir"))
	})
}

func setupBenchListDir(b *testing.B) string {
	b.Helper()
	ensureBenchProtected()
	root := b.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".git", "objects"), 0o755); err != nil {
		b.Fatal(err)
	}
	for i := range 150 {
		p := filepath.Join(root, fmt.Sprintf("file_%03d.go", i))
		if err := os.WriteFile(p, []byte("package demo\nfunc fn() {}\n"), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	for i := range 5 {
		chainDir := filepath.Join(root, fmt.Sprintf("pkg_%d", i), "src", "main", "java", "com", "octo", "service")
		if err := os.MkdirAll(chainDir, 0o755); err != nil {
			b.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(chainDir, "App.java"), []byte("class App {}\n"), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	for i := range 15 {
		d := filepath.Join(root, fmt.Sprintf("dir_%02d", i))
		if err := os.MkdirAll(d, 0o755); err != nil {
			b.Fatal(err)
		}
		for j := range 2 {
			if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("item_%d.txt", j)), []byte("x"), 0o644); err != nil {
				b.Fatal(err)
			}
		}
	}
	return root
}

func setupBenchSearchTree(b *testing.B) string {
	b.Helper()
	ensureBenchProtected()
	root := b.TempDir()

	// Skipped dirs with plenty of files to ensure WalkDir skips them cleanly.
	for _, skip := range []string{".git/objects", "node_modules/bigpkg"} {
		d := filepath.Join(root, filepath.FromSlash(skip))
		if err := os.MkdirAll(d, 0o755); err != nil {
			b.Fatal(err)
		}
		for i := range 50 {
			p := filepath.Join(d, fmt.Sprintf("ignored_%03d.js", i))
			if err := os.WriteFile(p, []byte("VerifyToken ignored\n"), 0o644); err != nil {
				b.Fatal(err)
			}
		}
	}

	var bodyBuilder strings.Builder
	for i := range 140 {
		fmt.Fprintf(&bodyBuilder, "// line %03d: standard boilerplate handler implementation for testing search throughput\n", i)
	}
	baseBody := bodyBuilder.String()

	for d := range 12 {
		dir := filepath.Join(root, fmt.Sprintf("internal/pkg%02d", d))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			b.Fatal(err)
		}
		for f := range 35 {
			name := fmt.Sprintf("handler_%02d.go", f)
			content := baseBody
			if d == 11 && f == 34 {
				name = "auth_verify.go"
				content = baseBody + "func VerifyToken(tok string) bool { return tok != \"\" }\n"
			}
			if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
				b.Fatal(err)
			}
		}
	}
	// Include a binary file to cover the NUL-byte skip path.
	if err := os.WriteFile(filepath.Join(root, "blob.bin"), []byte{0, 1, 2, 3, 4}, 0o644); err != nil {
		b.Fatal(err)
	}
	return root
}

func BenchmarkFilesList(b *testing.B) {
	root := setupBenchListDir(b)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		entries, err := files.List(root, "")
		if err != nil || len(entries) != 170 {
			b.Fatalf("List: len=%d err=%v", len(entries), err)
		}
	}
}

func BenchmarkFilesSearch(b *testing.B) {
	root := setupBenchSearchTree(b)

	b.Run("name", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			hits, err := files.Search(root, "auth", "name", 50)
			if err != nil || len(hits) == 0 {
				b.Fatalf("Search name: len=%d err=%v", len(hits), err)
			}
		}
	})

	b.Run("content_hit", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			hits, err := files.Search(root, "VerifyToken", "content", 50)
			if err != nil || len(hits) != 1 {
				b.Fatalf("Search content_hit: len=%d err=%v", len(hits), err)
			}
		}
	})

	b.Run("content_miss", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			hits, err := files.Search(root, "NonExistentNeedleXYZ999", "content", 50)
			if err != nil || len(hits) != 0 {
				b.Fatalf("Search content_miss: len=%d err=%v", len(hits), err)
			}
		}
	})
}

func BenchmarkFilesRead(b *testing.B) {
	root := b.TempDir()
	payload64K := strings.Repeat("func exampleLine() int { return 42 }\n", 1800)
	payload1M := strings.Repeat("func largeLineExample() int { return 42 }\n", 25000)
	if err := os.WriteFile(filepath.Join(root, "f64k.go"), []byte(payload64K), 0o644); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "f1m.go"), []byte(payload1M), 0o644); err != nil {
		b.Fatal(err)
	}

	b.Run("64KB", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			txt, _, err := files.Read(root, "f64k.go")
			if err != nil || len(txt) != len(payload64K) {
				b.Fatalf("Read 64KB: len=%d err=%v", len(txt), err)
			}
		}
	})

	b.Run("1MB", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			txt, _, err := files.Read(root, "f1m.go")
			if err != nil || len(txt) != len(payload1M) {
				b.Fatalf("Read 1MB: len=%d err=%v", len(txt), err)
			}
		}
	})
}
