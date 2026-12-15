package files_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/files"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

func TestSearchContextCancellation(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.go"), []byte("package a\nfunc Needle() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if _, err := files.SearchContext(ctx, root, "a", "name", 10); !errors.Is(err, context.Canceled) {
		t.Fatalf("name search with cancelled ctx = %v, want context.Canceled", err)
	}
	if _, err := files.SearchContext(ctx, root, "Needle", "content", 10); !errors.Is(err, context.Canceled) {
		t.Fatalf("content search with cancelled ctx = %v, want context.Canceled", err)
	}
}

func BenchmarkFilesSearchWithProtectDir(b *testing.B) {
	root := setupBenchSearchTree(b)
	local.ProtectDir(b.TempDir())

	b.Run("name", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			hits, err := files.SearchContext(context.Background(), root, "auth", "name", 50)
			if err != nil || len(hits) == 0 {
				b.Fatalf("SearchContext name: len=%d err=%v", len(hits), err)
			}
		}
	})

	b.Run("content_miss", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			hits, err := files.SearchContext(context.Background(), root, "NonExistentNeedleXYZ999", "content", 50)
			if err != nil || len(hits) != 0 {
				b.Fatalf("SearchContext content_miss: len=%d err=%v", len(hits), err)
			}
		}
	})
}
