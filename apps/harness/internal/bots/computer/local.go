package computer

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	dirMode               = 0o700
	defaultMaxWalkEntries = 50_000
)

var _ Backend = (*LocalWorkspaceBackend)(nil)

// LocalOption configures a LocalWorkspaceBackend.
type LocalOption func(*LocalWorkspaceBackend)

// WithHostProjectID overrides the host project ID reported in Status.
func WithHostProjectID(projectID string) LocalOption {
	return func(b *LocalWorkspaceBackend) {
		if projectID != "" {
			b.hostProjectID = projectID
		}
	}
}

// WithActiveProcsFunc supplies a callback returning active process count in the host project.
func WithActiveProcsFunc(fn func() int) LocalOption {
	return func(b *LocalWorkspaceBackend) {
		b.activeProcsFn = fn
	}
}

// WithClock overrides the clock used for LastActiveAt timestamps.
func WithClock(now func() time.Time) LocalOption {
	return func(b *LocalWorkspaceBackend) {
		if now != nil {
			b.now = now
		}
	}
}

// WithMaxWalkEntries overrides the entry cap used during disk usage walks.
func WithMaxWalkEntries(n int) LocalOption {
	return func(b *LocalWorkspaceBackend) {
		if n > 0 {
			b.maxWalkEntries = n
		}
	}
}

// LocalWorkspaceBackend implements Backend on a confined local directory tree
// rooted at {dataDir}/bots/workspace (0700) with shared/, tmp/, and bots/ subdirs.
type LocalWorkspaceBackend struct {
	root           string
	hostProjectID  string
	activeProcsFn  func() int
	now            func() time.Time
	maxWalkEntries int

	tmpMu sync.Mutex

	mu            sync.Mutex
	state         State
	wakingCount   int
	activeRefs    map[string]int
	diskUsedBytes int64
	diskUsedAt    time.Time
	diskWalkBusy  bool
	lastActiveAt  time.Time
	lastErr       string
	onStatus      func(Status)
}

const diskUsageCacheTTL = 30 * time.Second

// NewLocalWorkspaceBackend creates a LocalWorkspaceBackend rooted at {dataDir}/bots/workspace.
func NewLocalWorkspaceBackend(dataDir string, opts ...LocalOption) (*LocalWorkspaceBackend, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, fmt.Errorf("computer: data directory is required")
	}
	absRoot, err := filepath.Abs(filepath.Join(dataDir, "bots", "workspace"))
	if err != nil {
		return nil, fmt.Errorf("computer: resolve workspace root: %w", err)
	}
	b := &LocalWorkspaceBackend{
		root:           absRoot,
		hostProjectID:  DefaultHostProjectID,
		now:            time.Now,
		maxWalkEntries: defaultMaxWalkEntries,
		state:          StateIdle,
		activeRefs:     make(map[string]int),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(b)
		}
	}
	if err := b.ensureBaseDirs(); err != nil {
		return nil, err
	}
	return b, nil
}

func (b *LocalWorkspaceBackend) Kind() string          { return KindLocalWorkspace }
func (b *LocalWorkspaceBackend) WorkspaceRoot() string { return b.root }
func (b *LocalWorkspaceBackend) SharedDir() string     { return filepath.Join(b.root, "shared") }

// BotDir returns {workspace}/bots/{slug}, or empty string if slug is invalid.
func (b *LocalWorkspaceBackend) BotDir(slug string) string {
	if validateSlug(slug) != nil {
		return ""
	}
	return filepath.Join(b.root, "bots", slug)
}

func (b *LocalWorkspaceBackend) SetOnStatus(fn func(Status)) {
	b.mu.Lock()
	b.onStatus = fn
	b.mu.Unlock()
}

func (b *LocalWorkspaceBackend) Status(ctx context.Context) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	now := b.now()
	b.mu.Lock()
	hasValue := !b.diskUsedAt.IsZero()
	fresh := hasValue && now.Sub(b.diskUsedAt) < diskUsageCacheTTL
	shouldWalk := !fresh && !b.diskWalkBusy
	if shouldWalk {
		b.diskWalkBusy = true
	}
	b.mu.Unlock()

	if shouldWalk {
		if hasValue {
			// Serve stale disk usage immediately and refresh in the background so hot
			// GET /v1/bots requests never stall behind a 50k-entry directory walk.
			go func() {
				bgCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				used, err := b.diskUsage(bgCtx)
				b.mu.Lock()
				b.diskWalkBusy = false
				if err == nil {
					b.diskUsedBytes = used
					b.diskUsedAt = b.now()
				}
				b.mu.Unlock()
			}()
		} else {
			used, err := b.diskUsage(ctx)
			b.mu.Lock()
			b.diskWalkBusy = false
			if err == nil {
				b.diskUsedBytes = used
				b.diskUsedAt = b.now()
			}
			b.mu.Unlock()
			if err != nil {
				return Status{}, err
			}
		}
	}
	procs := b.readActiveProcs()
	b.mu.Lock()
	snap := b.snapshotLocked(procs)
	b.mu.Unlock()
	return snap, nil
}

func (b *LocalWorkspaceBackend) EnsureReady(ctx context.Context, botSlug string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := b.ensureBaseDirs(); err != nil {
		return err
	}
	if botSlug == "" {
		return nil
	}
	if err := validateSlug(botSlug); err != nil {
		return err
	}
	botRel := filepath.Join("bots", botSlug)
	botAbs, err := b.ResolvePath(botRel)
	if err != nil {
		return err
	}
	if err := ensureDir(botAbs); err != nil {
		return fmt.Errorf("computer: ensure bot dir %q: %w", botSlug, err)
	}
	return nil
}

func (b *LocalWorkspaceBackend) Wake(ctx context.Context) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	procs := b.readActiveProcs()
	b.mu.Lock()
	b.wakingCount++
	b.lastErr = ""
	b.state = b.recomputeStateLocked()
	wakingSnap := b.snapshotLocked(procs)
	cb := b.onStatus
	b.mu.Unlock()
	if cb != nil {
		cb(wakingSnap)
	}

	readyErr := b.ensureBaseDirs()
	var used int64
	if readyErr == nil {
		used, readyErr = b.diskUsage(ctx)
	}
	procs = b.readActiveProcs()

	b.mu.Lock()
	b.wakingCount--
	switch {
	case readyErr == nil:
		b.lastErr = ""
		b.diskUsedBytes = used
		b.diskUsedAt = b.now()
		b.lastActiveAt = b.now().UTC()
	case !errors.Is(readyErr, context.Canceled) && !errors.Is(readyErr, context.DeadlineExceeded):
		b.lastErr = readyErr.Error()
	}
	b.state = b.recomputeStateLocked()
	finalSnap := b.snapshotLocked(procs)
	cb = b.onStatus
	b.mu.Unlock()
	if cb != nil {
		cb(finalSnap)
	}
	if readyErr != nil {
		return finalSnap, readyErr
	}
	return finalSnap, nil
}

func (b *LocalWorkspaceBackend) MarkActive(botID string) func() {
	if strings.TrimSpace(botID) == "" {
		return func() {}
	}
	procs := b.readActiveProcs()
	b.mu.Lock()
	prevCount := b.activeRefs[botID]
	b.activeRefs[botID] = prevCount + 1
	b.lastActiveAt = b.now().UTC()
	prevState := b.state
	b.state = b.recomputeStateLocked()
	notify := prevCount == 0 || b.state != prevState
	var snap Status
	var cb func(Status)
	if notify {
		snap = b.snapshotLocked(procs)
		cb = b.onStatus
	}
	b.mu.Unlock()
	if notify && cb != nil {
		cb(snap)
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			procs := b.readActiveProcs()
			b.mu.Lock()
			cur := b.activeRefs[botID]
			changed := false
			if cur <= 1 {
				delete(b.activeRefs, botID)
				changed = cur == 1
			} else {
				b.activeRefs[botID] = cur - 1
			}
			b.lastActiveAt = b.now().UTC()
			prevState := b.state
			b.state = b.recomputeStateLocked()
			notify := changed || b.state != prevState
			var snap Status
			var cb func(Status)
			if notify {
				snap = b.snapshotLocked(procs)
				cb = b.onStatus
			}
			b.mu.Unlock()
			if notify && cb != nil {
				cb(snap)
			}
		})
	}
}

// ResolvePath confines rel strictly inside the workspace root, rejecting empty paths,
// NUL bytes, absolute paths, `..` traversal, and symlinks pointing outside the root.
func (b *LocalWorkspaceBackend) ResolvePath(rel string) (string, error) {
	if strings.TrimSpace(rel) == "" {
		return "", fmt.Errorf("%w: path is empty", ErrInvalidPath)
	}
	if strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("%w: NUL byte not allowed", ErrInvalidPath)
	}
	if filepath.IsAbs(rel) || filepath.VolumeName(rel) != "" || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, "\\") {
		return "", fmt.Errorf("%w: path must be relative", ErrInvalidPath)
	}
	for _, seg := range strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return "", fmt.Errorf("%w: parent traversal not allowed", ErrInvalidPath)
		}
	}
	clean := filepath.Clean(rel)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: path escapes workspace", ErrInvalidPath)
	}
	absTarget, err := filepath.Abs(filepath.Join(b.root, clean))
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidPath, err)
	}
	if !pathWithinRoot(absTarget, b.root) {
		return "", fmt.Errorf("%w: path escapes workspace", ErrInvalidPath)
	}
	realRoot, err := filepath.EvalSymlinks(b.root)
	if err != nil {
		return "", fmt.Errorf("%w: workspace root unavailable: %v", ErrInvalidPath, err)
	}
	realTarget, err := resolveRealPath(absTarget)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidPath, err)
	}
	if !pathWithinRoot(realTarget, realRoot) {
		return "", fmt.Errorf("%w: symlink escapes workspace", ErrInvalidPath)
	}
	return absTarget, nil
}

// ResetTemp safely clears and recreates {workspace}/tmp without touching shared/ or bots/.
func (b *LocalWorkspaceBackend) ResetTemp(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	b.tmpMu.Lock()
	tmpDir := filepath.Join(b.root, "tmp")
	fi, err := os.Lstat(tmpDir)
	switch {
	case err == nil && fi.Mode()&os.ModeSymlink != 0:
		if rmErr := os.Remove(tmpDir); rmErr != nil {
			b.tmpMu.Unlock()
			return fmt.Errorf("computer: remove symlinked tmp: %w", rmErr)
		}
	case err == nil:
		if rmErr := os.RemoveAll(tmpDir); rmErr != nil {
			b.tmpMu.Unlock()
			return fmt.Errorf("computer: clear tmp: %w", rmErr)
		}
	case !errors.Is(err, os.ErrNotExist):
		b.tmpMu.Unlock()
		return fmt.Errorf("computer: stat tmp: %w", err)
	}
	if mkErr := ensureDir(tmpDir); mkErr != nil {
		b.tmpMu.Unlock()
		return fmt.Errorf("computer: recreate tmp: %w", mkErr)
	}
	b.tmpMu.Unlock()

	used, err := b.diskUsage(ctx)
	if err != nil {
		return err
	}
	procs := b.readActiveProcs()
	b.mu.Lock()
	b.diskUsedBytes = used
	b.diskUsedAt = b.now()
	snap := b.snapshotLocked(procs)
	cb := b.onStatus
	b.mu.Unlock()
	if cb != nil {
		cb(snap)
	}
	return nil
}

func (b *LocalWorkspaceBackend) ensureBaseDirs() error {
	for _, dir := range []string{
		b.root,
		filepath.Join(b.root, "shared"),
		filepath.Join(b.root, "tmp"),
		filepath.Join(b.root, "bots"),
	} {
		if err := ensureDir(dir); err != nil {
			return fmt.Errorf("computer: ensure directory %q: %w", dir, err)
		}
	}
	return nil
}

func ensureDir(dir string) error {
	if fi, err := os.Lstat(dir); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("path %q is a symlink", dir)
		}
		if !fi.IsDir() {
			return fmt.Errorf("path %q is not a directory", dir)
		}
		if fi.Mode().Perm() != dirMode {
			return os.Chmod(dir, dirMode)
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return err
	}
	return os.Chmod(dir, dirMode)
}

func (b *LocalWorkspaceBackend) readActiveProcs() int {
	if b.activeProcsFn == nil {
		return 0
	}
	if n := b.activeProcsFn(); n > 0 {
		return n
	}
	return 0
}

func (b *LocalWorkspaceBackend) recomputeStateLocked() State {
	if len(b.activeRefs) > 0 {
		return StateActive
	}
	if b.wakingCount > 0 {
		return StateWaking
	}
	if b.lastErr != "" {
		return StateError
	}
	return StateIdle
}

func (b *LocalWorkspaceBackend) snapshotLocked(procs int) Status {
	active := make([]string, 0, len(b.activeRefs))
	for id, count := range b.activeRefs {
		if count > 0 {
			active = append(active, id)
		}
	}
	slices.Sort(active)
	var lastActive string
	if !b.lastActiveAt.IsZero() {
		lastActive = b.lastActiveAt.UTC().Format(time.RFC3339)
	}
	return Status{
		BackendKind:   KindLocalWorkspace,
		State:         b.state,
		WorkspacePath: b.root,
		HostProjectID: b.hostProjectID,
		ActiveBots:    active,
		ActiveProcs:   procs,
		DiskUsedBytes: b.diskUsedBytes,
		LastActiveAt:  lastActive,
		Error:         b.lastErr,
	}
}

func (b *LocalWorkspaceBackend) diskUsage(ctx context.Context) (int64, error) {
	var total int64
	entries := 0
	err := filepath.WalkDir(b.root, func(path string, d fs.DirEntry, walkErr error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if walkErr != nil {
			if path == b.root && errors.Is(walkErr, os.ErrNotExist) {
				return fs.SkipAll
			}
			return nil
		}
		entries++
		if entries > b.maxWalkEntries {
			return fs.SkipAll
		}
		if d == nil || !d.Type().IsRegular() {
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil {
			return nil
		}
		total += info.Size()
		return nil
	})
	if err != nil {
		return 0, err
	}
	return total, nil
}

func validateSlug(slug string) error {
	if slug == "" || len(slug) > 128 {
		return fmt.Errorf("%w: %q", ErrInvalidSlug, slug)
	}
	for i := 0; i < len(slug); i++ {
		c := slug[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return fmt.Errorf("%w: %q", ErrInvalidSlug, slug)
		}
		if !isAlphaNum && c != '-' && c != '_' && c != '.' {
			return fmt.Errorf("%w: %q", ErrInvalidSlug, slug)
		}
	}
	return nil
}

func resolveRealPath(absPath string) (string, error) {
	if _, err := os.Lstat(absPath); err == nil {
		return filepath.EvalSymlinks(absPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	parent := filepath.Dir(absPath)
	if parent == absPath {
		return "", fmt.Errorf("path not found")
	}
	realParent, err := resolveRealPath(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(realParent, filepath.Base(absPath)), nil
}

func pathWithinRoot(p, root string) bool {
	if p == root {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(p, root+sep)
}
