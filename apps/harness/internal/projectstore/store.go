package projectstore

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

const (
	// DefaultMaxOpenDBs caps idle per-project SQLite databases kept open in Store.dbs.
	DefaultMaxOpenDBs = 16
	defaultEvictGrace = 5 * time.Second
)

const registrySchema = `
CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	created_at TEXT NOT NULL
);`

// OpenOptions configures Store opening behavior.
type OpenOptions struct {
	// DeferPerms skips the recursive tightenTree walk during OpenWith (still
	// securing the root and projects directory); the caller should invoke
	// Store.TightenPerms asynchronously after startup.
	DeferPerms bool
	// MaxOpenDBs caps cached open project databases (0 = DefaultMaxOpenDBs, <0 = unlimited).
	MaxOpenDBs int
}

// Store is the registry index plus a cache of open per-project databases.
type Store struct {
	dir        string
	reg        *sql.DB
	maxOpen    int
	evictGrace time.Duration

	activeCheck atomic.Pointer[func(string) bool]

	createMu sync.Mutex
	opMu     sync.Mutex
	opLocks  map[string]*sync.Mutex

	mu     sync.RWMutex
	closed bool
	dbs    map[string]*DB
	// bad holds the projects whose database cannot be opened (unavailable.go).
	bad map[string]*UnavailableError
}

func Open(dataDir string) (*Store, error) {
	return OpenWith(dataDir, OpenOptions{})
}

// OpenWith opens the project store with explicit startup/cache options.
func OpenWith(dataDir string, opts OpenOptions) (*Store, error) {
	absDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	projectsDir := filepath.Join(absDir, "projects")
	if err := os.MkdirAll(projectsDir, privateDir); err != nil {
		return nil, err
	}
	if opts.DeferPerms {
		makePrivate(absDir)
		makePrivate(projectsDir)
	} else {
		// Data written by an older version, or under a wide umask, is closed to other users at every start.
		tightenTree(absDir, 3)
	}
	regPath := filepath.Join(absDir, "registry.sqlite")
	reg, err := openSQLite(regPath)
	if err != nil {
		return nil, registryErr(regPath, err)
	}
	v, err := userVersion(context.Background(), reg)
	if err != nil {
		_ = reg.Close()
		return nil, registryErr(regPath, err)
	}
	if v > SchemaVersion {
		_ = reg.Close()
		return nil, registryErr(regPath, &NewerSchemaError{Path: regPath, Version: v})
	}
	if v < SchemaVersion {
		if _, err := reg.Exec(registrySchema); err != nil {
			_ = reg.Close()
			return nil, registryErr(regPath, err)
		}
	}
	// Read the whole list once, so a damaged registry is found here and not by the first request.
	var n int
	if err := reg.QueryRow(`SELECT count(*) FROM projects`).Scan(&n); err != nil {
		_ = reg.Close()
		return nil, registryErr(regPath, err)
	}
	if v < SchemaVersion {
		if err := stampVersion(context.Background(), reg); err != nil {
			_ = reg.Close()
			return nil, registryErr(regPath, err)
		}
	}
	maxOpen := opts.MaxOpenDBs
	if maxOpen == 0 {
		maxOpen = DefaultMaxOpenDBs
	}
	return &Store{
		dir:        absDir,
		reg:        reg,
		maxOpen:    maxOpen,
		evictGrace: defaultEvictGrace,
		opLocks:    make(map[string]*sync.Mutex),
		dbs:        make(map[string]*DB),
		bad:        make(map[string]*UnavailableError),
	}, nil
}

// TightenPerms recursively tightens permissions on the data directory tree (depth 3).
func (s *Store) TightenPerms() {
	tightenTree(s.dir, 3)
}

// SetActiveCheck installs a predicate reporting whether project id currently has
// active turns so idle-DB LRU eviction never closes its open handles.
func (s *Store) SetActiveCheck(fn func(projectID string) bool) {
	if fn == nil {
		s.activeCheck.Store(nil)
		return
	}
	s.activeCheck.Store(&fn)
}

func (s *Store) isActive(id string) bool {
	if fn := s.activeCheck.Load(); fn != nil && *fn != nil {
		return (*fn)(id)
	}
	return false
}

func (s *Store) lockProject(id string) func() {
	s.opMu.Lock()
	m := s.opLocks[id]
	if m == nil {
		m = &sync.Mutex{}
		s.opLocks[id] = m
	}
	s.opMu.Unlock()
	m.Lock()
	return m.Unlock
}

func isMemorySQLite(path string) bool {
	return path == "" || path == ":memory:" || strings.HasPrefix(path, ":memory:") || strings.Contains(path, "file::memory:")
}

// openSQLite opens one serialized writer connection: WAL with synchronous=NORMAL
// (crash-safe in WAL mode without per-commit fsync stalls), busy timeout,
// 16 MiB page cache, memory temp_store, 64 MiB journal_size_limit, and a single
// writer so parallel agents never see SQLITE_BUSY from this process.
func openSQLite(path string) (*sql.DB, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	uriPath := filepath.ToSlash(abs)
	if !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{
		Scheme:   "file",
		Path:     uriPath,
		RawQuery: "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(1)&_pragma=cache_size(-16000)&_pragma=temp_store(MEMORY)&_pragma=journal_size_limit(67108864)",
	}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	makeSQLitePrivate(abs)
	return db, nil
}

// openSQLiteReader opens a concurrent query-only reader pool against a WAL database.
// For in-memory databases it returns (nil, nil) so callers share the writer handle.
func openSQLiteReader(path string) (*sql.DB, error) {
	if isMemorySQLite(path) {
		return nil, nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	uriPath := filepath.ToSlash(abs)
	if !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{
		Scheme:   "file",
		Path:     uriPath,
		RawQuery: "_pragma=busy_timeout(5000)&_pragma=query_only(1)&_pragma=cache_size(-4000)&_pragma=temp_store(MEMORY)",
	}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	s.closed = true
	toClose := make([]*DB, 0, len(s.dbs))
	for id, db := range s.dbs {
		toClose = append(toClose, db)
		delete(s.dbs, id)
	}
	s.mu.Unlock()
	var first error
	for _, db := range toClose {
		if err := db.close(); err != nil && first == nil {
			first = err
		}
	}
	if err := s.reg.Close(); err != nil && first == nil {
		first = err
	}
	return first
}

// ProjectDir is the data directory of a project (project.sqlite and files beside it).
func (s *Store) ProjectDir(id string) string { return s.projectDir(id) }

func (s *Store) projectDir(id string) string {
	return filepath.Join(s.dir, "projects", id)
}

// Create makes the project directory, database, orchestrator agent and registry row.
func (s *Store) Create(ctx context.Context, in NewProject) (*DB, error) {
	return s.CreateWithID(ctx, NewID("prj"), in)
}

// CreateWithID creates a project using an explicit ID (e.g. reserved internal host
// projects like "__bots__"). IDs prefixed with "__" are excluded from IDs() so they
// never surface in regular project listings.
func (s *Store) CreateWithID(ctx context.Context, id string, in NewProject) (*DB, error) {
	id = strings.TrimSpace(id)
	if id == "" || strings.ContainsAny(id, `/\`) || strings.Contains(id, "..") {
		return nil, fmt.Errorf("projectstore: invalid project id %q", id)
	}
	s.createMu.Lock()
	defer s.createMu.Unlock()
	unlock := s.lockProject(id)
	defer unlock()

	exists, err := s.Has(ctx, id)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, ErrExists
	}
	if err := os.MkdirAll(s.projectDir(id), privateDir); err != nil {
		return nil, err
	}
	db, err := s.openUnpublished(ctx, id)
	if err != nil {
		_ = os.RemoveAll(s.projectDir(id))
		return nil, err
	}
	if err := db.init(ctx, in); err != nil {
		_ = db.close()
		_ = os.RemoveAll(s.projectDir(id))
		return nil, err
	}
	db.touchUsed()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = db.close()
		_ = os.RemoveAll(s.projectDir(id))
		return nil, sql.ErrConnDone
	}
	_, err = s.reg.ExecContext(ctx, `INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)`, id, in.Name, Now())
	if err != nil {
		s.mu.Unlock()
		_ = db.close()
		_ = os.RemoveAll(s.projectDir(id))
		return nil, err
	}
	delete(s.bad, id)
	s.dbs[id] = db
	evicted := s.evictIdleLocked(id)
	s.mu.Unlock()
	for _, old := range evicted {
		_ = old.close()
	}
	return db, nil
}

// Get returns the open database for a registered project.
func (s *Store) Get(ctx context.Context, id string) (*DB, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.RLock()
	if db, ok := s.dbs[id]; ok {
		db.touchUsed()
		s.mu.RUnlock()
		return db, nil
	}
	if ue := s.bad[id]; ue != nil {
		s.mu.RUnlock()
		return nil, ue
	}
	s.mu.RUnlock()

	return s.openRegistered(ctx, id)
}

func (s *Store) openRegistered(ctx context.Context, id string) (*DB, error) {
	unlock := s.lockProject(id)
	defer unlock()

	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return nil, sql.ErrConnDone
	}
	if db, ok := s.dbs[id]; ok {
		db.touchUsed()
		s.mu.RUnlock()
		return db, nil
	}
	if ue := s.bad[id]; ue != nil {
		s.mu.RUnlock()
		return nil, ue
	}
	s.mu.RUnlock()

	var found string
	err := s.reg.QueryRowContext(ctx, `SELECT id FROM projects WHERE id = ?`, id).Scan(&found)
	if err == sql.ErrNoRows {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	path := filepath.Join(s.projectDir(id), "project.sqlite")
	sdb, err := openSQLite(path)
	if err != nil {
		s.mu.Lock()
		err = s.markBad(id, path, err)
		s.mu.Unlock()
		return nil, err
	}
	db := &DB{id: id, sql: sdb, dir: s.projectDir(id)}
	if err := db.migrate(ctx); err != nil {
		_ = sdb.Close()
		s.mu.Lock()
		err = s.markBad(id, path, err)
		s.mu.Unlock()
		return nil, err
	}
	rdb, err := openSQLiteReader(path)
	if err != nil {
		_ = sdb.Close()
		s.mu.Lock()
		err = s.markBad(id, path, err)
		s.mu.Unlock()
		return nil, err
	}
	db.read = rdb
	db.touchUsed()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = db.close()
		return nil, sql.ErrConnDone
	}
	s.dbs[id] = db
	evicted := s.evictIdleLocked(id)
	s.mu.Unlock()
	for _, old := range evicted {
		_ = old.close()
	}
	return db, nil
}

// evictIdleLocked removes least-recently-used inactive databases when Store.dbs
// exceeds s.maxOpen, returning removed handles to be closed outside s.mu.
func (s *Store) evictIdleLocked(keepID string) []*DB {
	if s.maxOpen <= 0 || len(s.dbs) <= s.maxOpen {
		return nil
	}
	now := time.Now().UnixNano()
	grace := int64(s.evictGrace)
	var evicted []*DB
	for len(s.dbs) > s.maxOpen {
		var victimID string
		var victimDB *DB
		var oldest int64
		for id, db := range s.dbs {
			if id == keepID || s.isActive(id) {
				continue
			}
			used := db.lastUsed.Load()
			if grace > 0 && now-used < grace {
				continue
			}
			if victimDB == nil || used < oldest {
				victimID, victimDB, oldest = id, db, used
			}
		}
		if victimDB == nil {
			break
		}
		delete(s.dbs, victimID)
		evicted = append(evicted, victimDB)
	}
	return evicted
}

func (s *Store) openUnpublished(ctx context.Context, id string) (*DB, error) {
	path := filepath.Join(s.projectDir(id), "project.sqlite")
	sdb, err := openSQLite(path)
	if err != nil {
		return nil, err
	}
	db := &DB{id: id, sql: sdb, dir: s.projectDir(id)}
	if err := db.migrate(ctx); err != nil {
		_ = sdb.Close()
		return nil, err
	}
	rdb, err := openSQLiteReader(path)
	if err != nil {
		_ = sdb.Close()
		return nil, err
	}
	db.read = rdb
	return db, nil
}

// Evict closes the cached database of a project; the next Get reopens it.
func (s *Store) Evict(id string) { s.drop(id) }

func (s *Store) drop(id string) {
	s.mu.Lock()
	db, ok := s.dbs[id]
	if ok {
		delete(s.dbs, id)
	}
	s.mu.Unlock()
	if ok {
		_ = db.close()
	}
}

func (s *Store) IDs(ctx context.Context) ([]string, error) {
	rows, err := s.reg.QueryContext(ctx, `SELECT id FROM projects WHERE substr(id, 1, 2) != '__' ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) Rename(ctx context.Context, id, name string) error {
	_, err := s.reg.ExecContext(ctx, `UPDATE projects SET name = ? WHERE id = ?`, name, id)
	return err
}

// Has reports whether id is registered in the project index without opening project.sqlite.
func (s *Store) Has(ctx context.Context, id string) (bool, error) {
	var found string
	err := s.reg.QueryRowContext(ctx, `SELECT id FROM projects WHERE id = ?`, id).Scan(&found)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// Delete removes the registry row and the project directory.
func (s *Store) Delete(ctx context.Context, id string) error {
	unlock := s.lockProject(id)
	defer unlock()
	s.mu.Lock()
	res, err := s.reg.ExecContext(ctx, `DELETE FROM projects WHERE id = ?`, id)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		s.mu.Unlock()
		return ErrNotFound
	}
	db, ok := s.dbs[id]
	if ok {
		delete(s.dbs, id)
	}
	delete(s.bad, id)
	s.mu.Unlock()
	if ok {
		_ = db.close()
	}
	dir := s.projectDir(id)
	makeWritableTree(dir)
	return os.RemoveAll(dir)
}

func makeWritableTree(root string) {
	_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil {
			return nil
		}
		mode := info.Mode()
		if mode&os.ModeSymlink != 0 {
			return nil
		}
		want := mode.Perm() | 0o200
		if d.IsDir() {
			want |= 0o700
		}
		if mode.Perm() != want {
			_ = os.Chmod(path, want)
		}
		return nil
	})
}

func NewID(prefix string) string {
	return prefix + "_" + strings.ToLower(rand.Text()[:16])
}
