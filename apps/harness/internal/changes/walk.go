package changes

import (
	"context"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/gitx"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// skipDirs are not walked in a folder that is not a git work tree (a git work
// tree uses its own ignore rules instead). Aligned with internal/files/ops.go.
var skipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"target":       true,
	"dist":         true,
	"build":        true,
	".next":        true,
	".nuxt":        true,
	".svelte-kit":  true,
	".turbo":       true,
	".cache":       true,
	".venv":        true,
	"venv":         true,
	"__pycache__":  true,
	"vendor":       true,
	"coverage":     true,
	"out":          true,
	".idea":        true,
	".vscode":      true,
}

type stamp struct {
	size  int64
	mtime int64
}

func stampOf(fi fs.FileInfo) stamp { return stamp{fi.Size(), fi.ModTime().UnixNano()} }

// list returns the regular files under root (slash paths relative to it) with
// size and mtime, whether root is a git work tree, and whether the walk stopped at MaxFiles.
func list(ctx context.Context, root string) (map[string]stamp, bool) {
	files, _, truncated := listWithGit(ctx, root)
	return files, truncated
}

func listWithGit(ctx context.Context, root string) (files map[string]stamp, isGit bool, truncated bool) {
	guard := local.NewWalkGuard(root)
	if guard.RootProtected() {
		return map[string]stamp{}, false, false
	}
	if paths, ok := gitList(ctx, root); ok {
		m, trunc := statAll(root, paths, guard)
		return m, true, trunc
	}
	out := map[string]stamp{}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if guard.IsProtected(p, false) || (p != root && skipDirs[d.Name()]) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || guard.IsProtected(p, false) {
			return nil
		}
		if len(out) >= MaxFiles {
			truncated = true
			return filepath.SkipAll
		}
		if fi, err := d.Info(); err == nil {
			rel, _ := filepath.Rel(root, p)
			out[filepath.ToSlash(rel)] = stamp{fi.Size(), fi.ModTime().UnixNano()}
		}
		return nil
	})
	return out, false, truncated
}

// gitList asks git for the tracked and untracked-but-not-ignored files, which
// respects .gitignore, .git/info/exclude and the global excludes. ok is false
// when root is not inside a git work tree (or git is missing).
func gitList(ctx context.Context, root string) ([]string, bool) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	// gitx.Run: the repository's own config and hooks never run a program (core.fsmonitor runs on ls-files).
	out, err := gitx.Run(ctx, root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil, false
	}
	var paths []string
	for _, p := range strings.Split(string(out), "\x00") {
		if p != "" && p != ".git" && !strings.HasPrefix(p, ".git/") {
			paths = append(paths, p)
		}
	}
	return paths, true
}

// gitHead returns the current HEAD commit SHA of root, or ("", false) when root
// is not a git repo or has no commits yet.
func gitHead(ctx context.Context, root string) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := gitx.Run(ctx, root, "rev-parse", "--verify", "HEAD")
	if err != nil {
		return "", false
	}
	rev := strings.TrimSpace(string(out))
	if rev == "" {
		return "", false
	}
	return rev, true
}

// gitDirtySet returns the set of slash-paths relative to root that differ from
// HEAD (staged, unstaged, or untracked). ok is false if git status fails.
func gitDirtySet(ctx context.Context, root string) (map[string]bool, bool) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	// Prefix when root is a subdirectory of a larger git repository.
	prefixOut, err := gitx.Run(ctx, root, "rev-parse", "--show-prefix")
	if err != nil {
		return nil, false
	}
	prefix := strings.TrimSpace(string(prefixOut))
	out, err := gitx.Run(ctx, root, "status", "--porcelain", "-z", "-uall")
	if err != nil {
		return nil, false
	}
	dirty := map[string]bool{}
	parts := strings.Split(string(out), "\x00")
	for i := 0; i < len(parts); i++ {
		rec := parts[i]
		if len(rec) < 4 {
			continue
		}
		x, y := rec[0], rec[1]
		p := rec[3:]
		if prefix != "" {
			if !strings.HasPrefix(p, prefix) {
				if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
					i++
				}
				continue
			}
			p = strings.TrimPrefix(p, prefix)
		}
		if p != "" {
			dirty[p] = true
		}
		// Rename/copy records in porcelain -z carry a second NUL-terminated old path.
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			i++
			if i < len(parts) {
				oldP := parts[i]
				if prefix == "" {
					if oldP != "" {
						dirty[oldP] = true
					}
				} else if strings.HasPrefix(oldP, prefix) {
					if trimmed := strings.TrimPrefix(oldP, prefix); trimmed != "" {
						dirty[trimmed] = true
					}
				}
			}
		}
	}
	return dirty, true
}

// gitShow reads a tracked file's bytes from a specific commit rev relative to root.
func gitShow(ctx context.Context, root, rev, rel string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// "./" resolves rel relative to git's current working directory (root),
	// working identically whether root is the repo top-level or a subdirectory.
	return gitx.Run(ctx, root, "show", rev+":./"+rel)
}

// statAll lstat's the listed paths: files git still lists but that are gone,
// directories (submodules) and symlinks are left out.
func statAll(root string, paths []string, guard *local.WalkGuard) (map[string]stamp, bool) {
	out := make(map[string]stamp, len(paths))
	truncated := false
	for _, rel := range paths {
		if len(out) >= MaxFiles {
			truncated = true
			break
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		fi, err := os.Lstat(full)
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		if guard.IsProtected(full, false) {
			continue
		}
		out[rel] = stamp{fi.Size(), fi.ModTime().UnixNano()}
	}
	return out, truncated
}

func warnTruncated(root string) {
	slog.Warn("change tracking: folder has more files than the snapshot walk covers; changes beyond the first files are not detected",
		"folder", root, "max_files", MaxFiles)
}
