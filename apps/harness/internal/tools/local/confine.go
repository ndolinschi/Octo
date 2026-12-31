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

	boundaryMu       sync.RWMutex
	boundaryObserver func(workspace, rel, abs string, err error)
)

// SetBoundaryObserver records workspace confinement outcomes (denied only).
func SetBoundaryObserver(fn func(workspace, rel, abs string, err error)) {
	boundaryMu.Lock()
	boundaryObserver = fn
	boundaryMu.Unlock()
}

func observeBoundary(workspace, rel, abs string, err error) {
	if err == nil {
		return
	}
	boundaryMu.RLock()
	fn := boundaryObserver
	boundaryMu.RUnlock()
	if fn != nil {
		fn(workspace, rel, abs, err)
	}
}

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

// WalkGuard caches protected-directory overlap analysis for a single workspace
// root walk so per-entry checks avoid repeating Abs/Lstat/EvalSymlinks syscalls
// when the workspace is disjoint from every protected directory.
type WalkGuard struct {
	workspace     string
	absWorkspace  string
	realWorkspace string
	protected     []string
	rootProtected bool
	overlap       bool // true if any protected dir lies inside absWorkspace or realWorkspace
}

// NewWalkGuard snapshots the current protected directory list and precomputes
// whether workspace itself is protected or contains any protected directory.
func NewWalkGuard(workspace string) *WalkGuard {
	protectedMu.RLock()
	var dirs []string
	if len(protected) > 0 {
		dirs = make([]string, len(protected))
		copy(dirs, protected)
	}
	protectedMu.RUnlock()
	g := &WalkGuard{workspace: workspace, protected: dirs}
	if len(dirs) == 0 {
		return g
	}
	absW, err := filepath.Abs(workspace)
	if err != nil {
		g.overlap = true
		return g
	}
	g.absWorkspace = absW
	realW := absW
	if rw, err := filepath.EvalSymlinks(absW); err == nil {
		realW = rw
	}
	g.realWorkspace = realW
	if isProtectedAgainst(dirs, absW, absW) || (realW != absW && isProtectedAgainst(dirs, realW, realW)) {
		g.rootProtected = true
		return g
	}
	for _, d := range dirs {
		if pathWithinRoot(d, absW) || pathWithinRoot(d, realW) {
			g.overlap = true
			break
		}
	}
	return g
}

// RootProtected reports whether the workspace root itself is protected.
func (g *WalkGuard) RootProtected() bool {
	return g != nil && g.rootProtected
}

// HasProtected reports whether any protected directories are registered.
func (g *WalkGuard) HasProtected() bool {
	return g != nil && len(g.protected) > 0
}

// IsProtected reports whether target (under g.workspace, with no unchecked
// symlinked ancestor) is protected. When isSymlink is false and workspace does
// not overlap any protected dir, this returns false in O(1) with zero syscalls.
func (g *WalkGuard) IsProtected(target string, isSymlink bool) bool {
	if g == nil || len(g.protected) == 0 {
		return false
	}
	if g.rootProtected {
		return true
	}
	if !isSymlink && !g.overlap {
		return false
	}
	if !isSymlink {
		absT := target
		if !filepath.IsAbs(absT) {
			var err error
			if absT, err = filepath.Abs(target); err != nil {
				return false
			}
		}
		if isProtectedAgainst(g.protected, g.absWorkspace, absT) {
			return true
		}
		if g.realWorkspace != g.absWorkspace {
			if rel, err := filepath.Rel(g.absWorkspace, absT); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				if isProtectedAgainst(g.protected, g.realWorkspace, filepath.Join(g.realWorkspace, rel)) {
					return true
				}
			}
		}
		return false
	}
	return IsProtectedFor(g.workspace, target)
}

// isProtectedAgainst is the lock-free equivalent of isProtectedFor using a snapshot of protected dirs.
func isProtectedAgainst(dirs []string, workspace, target string) bool {
	for _, d := range dirs {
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

// isProtectedFor reports whether target (an absolute path) is in or under a
// protected directory that workspace is not authorized to access. Access is
// allowed only when workspace itself is strictly inside a managed checkout root
// (<protected>/projects/<pid>/worktrees/<wid>/<label>[/...] or
// <protected>/projects/<pid>/review/<rid>[/...]) and target stays inside
// workspace.
func isProtectedFor(workspace, target string) bool {
	protectedMu.RLock()
	defer protectedMu.RUnlock()
	return isProtectedAgainst(protected, workspace, target)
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
		return len(segs) >= 5 && segs[3] != "" && segs[4] != ""
	case "review":
		return segs[3] != ""
	default:
		return false
	}
}

// Resolve returns the absolute path of rel under root, rejecting absolute
// paths, traversal and symlink escape. An empty rel is an error.
func Resolve(root, rel string) (string, error) {
	abs, err := resolveUnderWorkspace(root, rel)
	observeBoundary(root, rel, abs, err)
	return abs, err
}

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
		observeBoundary(root, rel, abs, err)
		return "", err
	}
	if hasGitSegment(filepath.Clean(rel)) {
		observeBoundary(root, rel, abs, ErrGitPath)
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
		observeBoundary(root, rel, abs, ErrGitPath)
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
