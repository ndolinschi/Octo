package local

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/ndolinschi/Octo/apps/harness/internal/gitx"
)

func init() {
	gitx.SetProtectedPathCheck(IsProtectedFor)
}

// ErrProtectedDir reports that a resolved path falls inside a protected harness
// data directory outside an authorized managed checkout root.
var ErrProtectedDir = errors.New("path is not available: it is inside the harness data directory")

var (
	protectedMu sync.RWMutex
	protected   []string
)

// ProtectDir closes dir (the harness data directory, which holds the bridge
// API token) to every path this package resolves, wherever a project folder
// sits, including a folder that contains the data directory. Managed worktree
// checkouts (<dir>/projects/<pid>/worktrees/<wid>/<label>) and review checkouts
// (<dir>/projects/<pid>/review/<rid>) remain usable ONLY when the workspace
// root itself is strictly inside that checkout. It is for the harness's own
// file tools and file API; a shell command is not confined.
func ProtectDir(dir string) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return
	}
	protectedMu.Lock()
	defer protectedMu.Unlock()
	if !slices.Contains(protected, abs) {
		protected = append(protected, abs)
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil && real != abs && !slices.Contains(protected, real) {
		protected = append(protected, real)
	}
}

// IsProtectedFor reports whether target is in or under a protected directory
// that workspace is not authorized to access. Access is allowed only when
// workspace itself is strictly inside a managed checkout root
// (<protected>/projects/<pid>/worktrees/<wid>/<label>[/...] or
// <protected>/projects/<pid>/review/<rid>[/...]) and target stays inside
// workspace.
func IsProtectedFor(workspace, target string) bool {
	protectedMu.RLock()
	hasProtected := len(protected) > 0
	protectedMu.RUnlock()
	if !hasProtected {
		return false
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	absWorkspace := ""
	if workspace != "" {
		if aw, err := filepath.Abs(workspace); err == nil {
			absWorkspace = aw
		}
	}
	if isProtectedFor(absWorkspace, absTarget) {
		return true
	}
	realTarget, err := resolveRealPath(absTarget)
	if err != nil {
		realTarget = absTarget
	}
	realWorkspace := absWorkspace
	if absWorkspace != "" {
		if rw, err := filepath.EvalSymlinks(absWorkspace); err == nil {
			realWorkspace = rw
		}
	}
	if realTarget != absTarget || realWorkspace != absWorkspace {
		return isProtectedFor(realWorkspace, realTarget)
	}
	return false
}

// isProtectedFor reports whether target (an absolute path) is in or under a
// protected directory that workspace is not authorized to access. Access is
// allowed only when workspace itself is strictly inside a managed checkout root
// (<protected>/projects/<pid>/worktrees/<wid>/<label>[/...] or
// <protected>/projects/<pid>/review/<rid>[/...]) and target stays inside
// workspace.
func isProtectedFor(workspace, target string) bool {
	protectedMu.RLock()
	defer protectedMu.RUnlock()
	for _, d := range protected {
		if !pathWithinRoot(target, d) {
			continue
		}
		if isManagedCheckoutRoot(workspace, d) && pathWithinRoot(target, workspace) {
			continue
		}
		return true
	}
	return false
}

// isManagedCheckoutRoot reports whether workspace is strictly inside an
// Octo-managed project worktree or review checkout under protectedDir.
func isManagedCheckoutRoot(workspace, protectedDir string) bool {
	if workspace == "" || !pathWithinRoot(workspace, protectedDir) {
		return false
	}
	rel, err := filepath.Rel(protectedDir, workspace)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	segs := strings.Split(filepath.ToSlash(rel), "/")
	if len(segs) < 4 || segs[0] != "projects" || segs[1] == "" {
		return false
	}
	switch segs[2] {
	case "worktrees":
		// projects/<pid>/worktrees/<wid>/<label>[/...] (depth >= 4 below projects)
		return len(segs) >= 5 && segs[3] != "" && segs[4] != ""
	case "review":
		// projects/<pid>/review/<rid>[/...] (depth >= 3 below projects)
		return segs[3] != ""
	default:
		return false
	}
}

// Resolve returns the absolute path of rel under root, rejecting absolute
// paths, traversal and symlink escape. An empty rel is an error.
func Resolve(root, rel string) (string, error) { return resolveUnderWorkspace(root, rel) }

// ErrGitPath: a write, delete, rename or revert names a path inside a Git
// directory (or a worktree's or submodule's .git file). Git runs programs
// named there (core.fsmonitor, hooks, ...) on the harness's own git calls,
// so a file write must never reach it; reads are allowed.
var ErrGitPath = errors.New("path is inside .git: Octo does not change Git's own files")

// ResolveWritable is Resolve for a path about to be written, deleted,
// renamed or restored: it also refuses any path with a .git segment, matched
// case-insensitively (case-insensitive file systems), both as named and after
// symlinks are followed.
func ResolveWritable(root, rel string) (string, error) {
	abs, err := resolveUnderWorkspace(root, rel)
	if err != nil {
		return "", err
	}
	if hasGitSegment(filepath.Clean(rel)) {
		return "", ErrGitPath
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	realTarget, err := resolveRealPath(abs)
	if err != nil {
		return "", err
	}
	if inside, err := filepath.Rel(realRoot, realTarget); err != nil || hasGitSegment(inside) {
		return "", ErrGitPath
	}
	return abs, nil
}

func hasGitSegment(p string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(p), "/") {
		if strings.EqualFold(seg, ".git") {
			return true
		}
	}
	return false
}

func resolveUnderWorkspace(workspace, rel string) (string, error) {
	if rel == "" {
		return "", fmt.Errorf("path required")
	}
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("path must be relative to workspace")
	}
	clean := filepath.Clean(rel)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes workspace")
	}
	joined := filepath.Join(workspace, clean)
	absTarget, err := filepath.Abs(joined)
	if err != nil {
		return "", err
	}
	absWorkspace, err := filepath.Abs(workspace)
	if err != nil {
		return "", err
	}
	if absTarget != absWorkspace && !strings.HasPrefix(absTarget, absWorkspace+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes workspace")
	}
	realWorkspace, err := filepath.EvalSymlinks(absWorkspace)
	if err != nil {
		return "", err
	}
	realTarget, err := resolveRealPath(absTarget)
	if err != nil {
		return "", err
	}
	if !pathWithinRoot(realTarget, realWorkspace) {
		return "", fmt.Errorf("path escapes workspace")
	}
	if isProtectedFor(realWorkspace, realTarget) || isProtectedFor(absWorkspace, absTarget) {
		return "", ErrProtectedDir
	}
	return absTarget, nil
}

func resolveRealPath(absPath string) (string, error) {
	if _, err := os.Lstat(absPath); err == nil {
		return filepath.EvalSymlinks(absPath)
	} else if !os.IsNotExist(err) {
		return "", err
	}
	parent := filepath.Dir(absPath)
	base := filepath.Base(absPath)
	if parent == absPath {
		return "", fmt.Errorf("path not found")
	}
	realParent, err := resolveRealPath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(realParent, base), nil
}

func pathWithinRoot(path, root string) bool {
	if path == root {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(path, root+sep)
}
