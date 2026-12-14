package changes

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"sync"

	"github.com/ndolinschi/Octo/apps/harness/internal/diff"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// Folder is a project folder: its label and absolute path.
type Folder struct{ Label, Path string }

// Scope says who a recorded change belongs to.
type Scope struct {
	// TurnID is the id of the orchestrator's user message that started the turn.
	TurnID      int64
	AgentID     string
	SessionID   string
	WorkspaceID string
	ToolUseID   string
	// Source is "write_file", "acp_fs", "bash" or "acp_turn".
	Source string
}

// Sources of a change.
const (
	SourceWriteFile = "write_file"
	SourceACPFS     = "acp_fs"
	SourceBash      = "bash"
	SourceACPTurn   = "acp_turn"
)

type entry struct {
	stamp
	// hash is "" for a file that was not read (too large to keep, or backed by gitRef).
	hash   string
	shadow bool
	// gitRef is the commit SHA whose blob matches this file's pre-image when clean
	// at baseline (resolved lazily via git show only if the file changes).
	gitRef string
}

type pendingRecord struct {
	scope      Scope
	folder     string
	folderPath string
	rel        string
	before     Side
	beforeRef  string // non-empty when before should be lazily loaded via git show <beforeRef>:./<rel>
	beforeSize int64
	after      Side
}

// Tracker records the changes of one project. It keeps, per folder, an index
// of every file seen (size, mtime, hash or git commit ref) and a copy of each
// dirty/non-git text file up to MaxShadowFile in the project's data directory
// (the pre-image of a later change), within MaxShadowTotal; past that a change
// is recorded without diff.
type Tracker struct {
	db *projectstore.DB
	// OnChange is called for every recorded change (outside the tracker's lock).
	OnChange func(projectstore.Change)

	shadowDir string

	mu          sync.Mutex
	idx         map[string]map[string]*entry // folder path -> slash path -> entry
	shadowHave  map[string]int64             // hash -> size of the shadow copy
	shadowBytes int64
	inflight    map[string]int // folder path -> open snapshot windows
}

// NewTracker starts with an empty pre-image store (a previous process's copies
// are removed: the index that described them is gone).
func NewTracker(db *projectstore.DB) *Tracker {
	t := &Tracker{
		db: db, shadowDir: filepath.Join(db.Dir(), "shadow"),
		idx: map[string]map[string]*entry{}, shadowHave: map[string]int64{}, inflight: map[string]int{},
	}
	_ = os.RemoveAll(t.shadowDir)
	return t
}

// Begin takes the "before" snapshot. While another snapshot window is open on
// the same folder it is not rescanned (that would absorb the other window's
// changes unrecorded); independent worktree folders keep independent windows.
func (t *Tracker) Begin(ctx context.Context, folders []Folder) {
	if len(folders) == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	var idle []Folder
	for _, f := range folders {
		if t.inflight[f.Path] == 0 {
			idle = append(idle, f)
		}
		t.inflight[f.Path]++
	}
	if len(idle) > 0 {
		t.scan(ctx, idle, false, Scope{}, nil)
	}
}

// End takes the "after" snapshot and records what differs from the index as
// changes of scope. Every Begin needs one End.
func (t *Tracker) End(ctx context.Context, folders []Folder, scope Scope) []projectstore.Change {
	if len(folders) == 0 {
		return nil
	}
	wctx := context.WithoutCancel(ctx)
	var pending []pendingRecord
	t.mu.Lock()
	for _, f := range folders {
		if n := t.inflight[f.Path] - 1; n > 0 {
			t.inflight[f.Path] = n
		} else {
			delete(t.inflight, f.Path)
		}
	}
	t.scan(wctx, folders, true, scope, &pending)
	t.mu.Unlock()

	recorded := t.commitPending(wctx, pending)
	t.notify(recorded)
	return recorded
}

func (t *Tracker) notify(list []projectstore.Change) {
	if t.OnChange == nil {
		return
	}
	for _, c := range list {
		t.OnChange(c)
	}
}

// PreWrite reads the file as it is before an explicit write.
func (t *Tracker) PreWrite(abs string) Side {
	s, err := ReadSide(abs)
	if err != nil {
		slog.Warn("change tracking: read before write", "err", err)
	}
	return s
}

// PostWrite records the change an explicit write made to rel under f and
// updates the index so a later snapshot does not count it again.
func (t *Tracker) PostWrite(ctx context.Context, scope Scope, f Folder, rel string, before Side) (projectstore.Change, bool) {
	abs := filepath.Join(f.Path, filepath.FromSlash(rel))
	after, err := ReadSide(abs)
	if err != nil {
		slog.Warn("change tracking: read after write", "err", err)
		return projectstore.Change{}, false
	}
	t.mu.Lock()
	if m := t.idx[f.Path]; m != nil {
		t.setIndex(m, rel, after)
	}
	t.mu.Unlock()

	nc, ok := buildNewChange(scope, f.Label, rel, before, after)
	if !ok {
		return projectstore.Change{}, false
	}
	c, err := t.db.AddChange(context.WithoutCancel(ctx), nc)
	if err != nil {
		slog.Error("record change", "folder", f.Label, "path", rel, "err", err)
		return projectstore.Change{}, false
	}
	t.notify([]projectstore.Change{c})
	return c, true
}

// setIndex stores the file's state s in the index (and the pre-image copy).
// The stamp is the one ReadSide took before reading the content: a stat taken
// now could already describe a later write (another agent's command still
// running), which the next snapshot would then skip as unchanged.
func (t *Tracker) setIndex(m map[string]*entry, rel string, s Side) {
	if !s.Exists {
		delete(m, rel)
		return
	}
	e := &entry{hash: s.Hash, stamp: s.seen}
	if s.Blob != nil && len(s.Blob) <= MaxShadowFile {
		e.shadow = t.shadowPut(s.Hash, s.Blob)
	}
	m[rel] = e
}

// scan walks every folder. With record false it only brings the index up to
// date; with record true each difference is queued into out for batched commit
// outside Tracker.mu.
func (t *Tracker) scan(ctx context.Context, folders []Folder, record bool, scope Scope, out *[]pendingRecord) {
	for _, f := range folders {
		if ctx.Err() != nil && !record {
			return
		}
		files, isGit, truncated := listWithGit(ctx, f.Path)
		if truncated {
			warnTruncated(f.Path)
		}
		m := t.idx[f.Path]
		if m == nil {
			m = map[string]*entry{}
			t.idx[f.Path] = m
			t.baseline(ctx, f, files, isGit, m)
			continue
		}
		for rel, st := range files {
			old := m[rel]
			if old != nil && old.stamp == st {
				continue
			}
			abs := filepath.Join(f.Path, filepath.FromSlash(rel))
			after, err := ReadSide(abs)
			if err != nil || !after.Exists {
				continue
			}
			if old != nil && old.hash != "" && old.hash == after.Hash {
				old.stamp = st // touched, not changed
				continue
			}
			var before Side
			var beforeRef string
			var beforeSize int64
			if record {
				if old != nil && old.gitRef != "" && !old.shadow && old.hash == "" {
					beforeRef = old.gitRef
					beforeSize = old.size
				} else {
					before = t.sideOfEntry(old)
				}
			}
			t.setIndex(m, rel, after)
			if record && out != nil {
				*out = append(*out, pendingRecord{
					scope: scope, folder: f.Label, folderPath: f.Path, rel: rel,
					before: before, beforeRef: beforeRef, beforeSize: beforeSize, after: after,
				})
			}
		}
		for rel, old := range m {
			if _, ok := files[rel]; ok {
				continue
			}
			abs := filepath.Join(f.Path, filepath.FromSlash(rel))
			if _, err := os.Lstat(abs); err == nil || !errors.Is(err, os.ErrNotExist) {
				continue // still there (beyond the walk cap) or unreadable
			}
			delete(m, rel)
			if record && out != nil {
				var before Side
				var beforeRef string
				var beforeSize int64
				if old != nil && old.gitRef != "" && !old.shadow && old.hash == "" {
					beforeRef = old.gitRef
					beforeSize = old.size
				} else {
					before = t.sideOfEntry(old)
				}
				*out = append(*out, pendingRecord{
					scope: scope, folder: f.Label, folderPath: f.Path, rel: rel,
					before: before, beforeRef: beforeRef, beforeSize: beforeSize,
				})
			}
		}
	}
}

// baseline indexes a folder seen for the first time: nothing is recorded.
// For git worktrees with a HEAD commit, clean tracked files record the commit
// SHA lazily (zero disk reads or shadow copies); only dirty/untracked files
// (or non-git folders) are hashed and copied to the shadow store upfront.
func (t *Tracker) baseline(ctx context.Context, f Folder, files map[string]stamp, isGit bool, m map[string]*entry) {
	var headRev string
	var dirty map[string]bool
	if isGit {
		if rev, ok := gitHead(ctx, f.Path); ok {
			if d, ok := gitDirtySet(ctx, f.Path); ok {
				headRev = rev
				dirty = d
			}
		}
	}
	for rel, st := range files {
		if headRev != "" && !dirty[rel] {
			m[rel] = &entry{stamp: st, gitRef: headRev}
			continue
		}
		e := &entry{stamp: st}
		if st.size <= MaxShadowFile {
			abs := filepath.Join(f.Path, filepath.FromSlash(rel))
			if data, err := os.ReadFile(abs); err == nil {
				e.hash = hashBytes(data)
				if isText(data) {
					e.shadow = t.shadowPut(e.hash, data)
				}
			}
		}
		m[rel] = e
	}
}

// sideOfEntry rebuilds a file's earlier state from the index and the pre-image
// store. Without a copy the side has no blob.
func (t *Tracker) sideOfEntry(e *entry) Side {
	if e == nil {
		return Side{}
	}
	s := Side{Exists: true, Size: e.size, Hash: e.hash}
	if e.shadow {
		if data, err := t.shadowGet(e.hash); err == nil {
			s.Blob = data
			return s
		}
	}
	s.Note = projectstore.NoteNoPreimage
	if e.size > MaxShadowFile {
		s.Note = projectstore.NoteTooLarge
	}
	return s
}

func resolveGitPreimage(ctx context.Context, folderPath, rel, rev string, size int64) Side {
	if size > MaxShadowFile {
		return Side{Exists: true, Size: size, Note: projectstore.NoteTooLarge}
	}
	data, err := gitShow(ctx, folderPath, rev, rel)
	if err != nil {
		return Side{Exists: true, Size: size, Note: projectstore.NoteNoPreimage}
	}
	return sideOfBytes(data)
}

func (t *Tracker) commitPending(ctx context.Context, pending []pendingRecord) []projectstore.Change {
	if len(pending) == 0 {
		return nil
	}
	batch := make([]projectstore.NewChange, 0, len(pending))
	for _, p := range pending {
		before := p.before
		if p.beforeRef != "" {
			before = resolveGitPreimage(ctx, p.folderPath, p.rel, p.beforeRef, p.beforeSize)
		}
		if nc, ok := buildNewChange(p.scope, p.folder, p.rel, before, p.after); ok {
			batch = append(batch, nc)
		}
	}
	if len(batch) == 0 {
		return nil
	}
	recorded, err := t.db.AddChanges(ctx, batch)
	if err != nil {
		slog.Error("record changes batch", "count", len(batch), "err", err)
		return nil
	}
	return recorded
}

// buildNewChange prepares one NewChange (computing line diffs); false when before and after are identical.
func buildNewChange(scope Scope, folder, rel string, before, after Side) (projectstore.NewChange, bool) {
	kind := projectstore.ChangeModified
	switch {
	case !before.Exists && !after.Exists:
		return projectstore.NewChange{}, false
	case !before.Exists:
		kind = projectstore.ChangeCreated
	case !after.Exists:
		kind = projectstore.ChangeDeleted
	case before.Hash != "" && before.Hash == after.Hash:
		return projectstore.NewChange{}, false
	}
	nc := projectstore.NewChange{Change: projectstore.Change{
		TurnID: scope.TurnID, AgentID: scope.AgentID, SessionID: scope.SessionID, WorkspaceID: scope.WorkspaceID,
		Folder: folder, Path: rel, Kind: kind, Source: scope.Source, ToolUseID: scope.ToolUseID,
	}}
	if before.Exists && before.Hash != "" {
		nc.BeforeHash, nc.BeforeBlob = &before.Hash, before.Blob
	}
	if after.Exists && after.Hash != "" {
		nc.AfterHash, nc.AfterBlob = &after.Hash, after.Blob
	}
	// A diff needs the content of every side that exists.
	switch {
	case before.Exists && before.Blob == nil:
		nc.Note = firstNote(before.Note, projectstore.NoteNoPreimage)
	case after.Exists && after.Blob == nil:
		nc.Note = firstNote(after.Note, projectstore.NoteTooLarge)
	default:
		a, r := diff.Count(string(before.Blob), string(after.Blob))
		nc.Added, nc.Removed = &a, &r
	}
	return nc, true
}

func firstNote(n, def string) string {
	if n != "" {
		return n
	}
	return def
}
