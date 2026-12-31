package evidence

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Default rotate when the active file exceeds this size (bytes).
const DefaultMaxBytes = 10 << 20

// DefaultMaxFiles is how many rotated files to keep (excluding the active file).
const DefaultMaxFiles = 4

// Log is an append-only JSONL evidence file under the harness data directory.
type Log struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	maxFiles int
	prevHash string
	now      func() time.Time
	disabled bool
}

// Options opens a Log under dataDir.
type Options struct {
	DataDir  string
	MaxBytes int64
	MaxFiles int
	Now      func() time.Time
	Disabled bool
}

// Open creates {dataDir}/evidence.jsonl with mode 0600.
func Open(opts Options) (*Log, error) {
	if opts.DataDir == "" {
		return nil, errors.New("evidence: data directory required")
	}
	if err := os.MkdirAll(opts.DataDir, 0o700); err != nil {
		return nil, err
	}
	maxB := opts.MaxBytes
	if maxB <= 0 {
		maxB = DefaultMaxBytes
	}
	maxF := opts.MaxFiles
	if maxF <= 0 {
		maxF = DefaultMaxFiles
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	path := filepath.Join(opts.DataDir, "evidence.jsonl")
	l := &Log{
		path: path, maxBytes: maxB, maxFiles: maxF, now: now, disabled: opts.Disabled,
	}
	if err := l.loadTailHash(); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	return l, nil
}

func nowUTC() time.Time { return time.Now().UTC() }

// Disabled reports whether recording is turned off (mutation tests only).
func (l *Log) Disabled() bool {
	return l == nil || l.disabled
}

// SetDisabled toggles recording (tests only).
func (l *Log) SetDisabled(off bool) {
	if l == nil {
		return
	}
	l.mu.Lock()
	l.disabled = off
	l.mu.Unlock()
}

// Record appends one line.
func (l *Log) Record(in Input) {
	if l == nil || l.disabled {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if in.At.IsZero() {
		in.At = l.now()
	}
	rec := finalizeRecord(in, l.prevHash)
	line, err := json.Marshal(rec)
	if err != nil {
		return
	}
	line = append(line, '\n')
	if err := l.appendLineLocked(line); err != nil {
		return
	}
	l.prevHash = rec.Hash
}

func (l *Log) appendLineLocked(line []byte) error {
	if err := l.rotateIfNeededLocked(int64(len(line))); err != nil {
		return err
	}
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_ = os.Chmod(l.path, 0o600)
	_, err = f.Write(line)
	return err
}

func (l *Log) rotateIfNeededLocked(extra int64) error {
	fi, err := os.Stat(l.path)
	if err != nil {
		if os.IsNotExist(err) {
			l.prevHash = genesisHash
			return nil
		}
		return err
	}
	if fi.Size()+extra <= l.maxBytes {
		return nil
	}
	_ = os.Rename(l.path, l.rotated(1))
	for i := l.maxFiles; i >= 1; i-- {
		from := l.rotated(i)
		if _, err := os.Stat(from); err != nil {
			continue
		}
		if i >= l.maxFiles {
			_ = os.Remove(from)
			continue
		}
		_ = os.Rename(from, l.rotated(i+1))
	}
	l.prevHash = genesisHash
	return nil
}

func (l *Log) rotated(n int) string {
	return fmt.Sprintf("%s.%d", l.path, n)
}

func (l *Log) loadTailHash() error {
	f, err := os.Open(l.path)
	if err != nil {
		if os.IsNotExist(err) {
			l.prevHash = genesisHash
			return nil
		}
		return err
	}
	defer f.Close()
	var last []byte
	sc := bufio.NewScanner(f)
	buf := make([]byte, 0, 64*1024)
	sc.Buffer(buf, 1024*1024)
	for sc.Scan() {
		last = append([]byte(nil), sc.Bytes()...)
	}
	if len(last) == 0 {
		l.prevHash = genesisHash
		return sc.Err()
	}
	var rec Record
	if err := json.Unmarshal(last, &rec); err != nil {
		return err
	}
	if rec.Hash == "" {
		return errors.New("evidence: tail record missing hash")
	}
	l.prevHash = rec.Hash
	return sc.Err()
}

// Read returns newest-first records matching filters.
func (l *Log) Read(projectID, sessionID string, limit int) ([]Record, int, error) {
	if l == nil {
		return []Record{}, 0, nil
	}
	if limit <= 0 {
		limit = 50
	}
	all, err := l.allRecordsChrono()
	if err != nil {
		return nil, 0, err
	}
	total := 0
	out := make([]Record, 0, limit)
	for i := len(all) - 1; i >= 0; i-- {
		rec := all[i]
		if projectID != "" && rec.ProjectID != projectID {
			continue
		}
		if sessionID != "" && rec.SessionID != sessionID {
			continue
		}
		total++
		if len(out) < limit {
			out = append(out, rec)
		}
	}
	return out, total, nil
}

func (l *Log) allRecordsChrono() ([]Record, error) {
	paths, err := l.chronoPaths()
	if err != nil {
		return nil, err
	}
	var all []Record
	for _, p := range paths {
		chunk, err := readFileRecords(p)
		if err != nil {
			return nil, err
		}
		all = append(all, chunk...)
	}
	return all, nil
}

func (l *Log) chronoPaths() ([]string, error) {
	dir := filepath.Dir(l.path)
	base := filepath.Base(l.path)
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	type rot struct {
		n    int
		path string
	}
	var rots []rot
	hasActive := false
	for _, e := range ents {
		name := e.Name()
		if name == base {
			hasActive = true
			continue
		}
		if !strings.HasPrefix(name, base+".") {
			continue
		}
		suffix := strings.TrimPrefix(name, base+".")
		n, err := strconv.Atoi(suffix)
		if err != nil {
			continue
		}
		rots = append(rots, rot{n: n, path: filepath.Join(dir, name)})
	}
	sort.Slice(rots, func(i, j int) bool { return rots[i].n > rots[j].n })
	out := make([]string, 0, len(rots)+1)
	for _, r := range rots {
		out = append(out, r.path)
	}
	if hasActive {
		out = append(out, l.path)
	}
	return out, nil
}

func readFileRecords(path string) ([]Record, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	var out []Record
	sc := bufio.NewScanner(f)
	buf := make([]byte, 0, 64*1024)
	sc.Buffer(buf, 1024*1024)
	for sc.Scan() {
		var rec Record
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			return nil, fmt.Errorf("evidence: parse %s: %w", path, err)
		}
		out = append(out, rec)
	}
	return out, sc.Err()
}

// Path is the active JSONL file.
func (l *Log) Path() string {
	if l == nil {
		return ""
	}
	return l.path
}

// Verify checks hash chain integrity for this log and its rotations.
func (l *Log) Verify() (VerifyReport, error) {
	if l == nil {
		return VerifyReport{OK: true}, nil
	}
	return VerifyPaths(l.path, l.maxFiles)
}

// VerifyPaths checks hash chains across rotated files (newest rotation number first).
func VerifyPaths(active string, maxFiles int) (VerifyReport, error) {
	st := VerifyReport{Path: active}
	l := &Log{path: active, maxFiles: maxFiles}
	paths, err := l.chronoPaths()
	if err != nil {
		return st, err
	}
	prev := genesisHash
	idx := 0
	for _, fp := range paths {
		recs, err := readFileRecords(fp)
		if err != nil {
			return st, err
		}
		for _, rec := range recs {
			idx++
			if rec.Hash == "" {
				st.Detail = "missing hash"
				st.BrokenAt = idx
				return st, nil
			}
			if rec.Hash != hashRecord(rec) {
				st.BrokenAt = idx
				st.Detail = "record hash mismatch"
				return st, nil
			}
			if rec.PrevHash != prev {
				st.BrokenAt = idx
				st.Detail = "prevHash chain broken"
				return st, nil
			}
			prev = rec.Hash
		}
	}
	st.OK = true
	st.Records = idx
	return st, nil
}

// VerifyReport is the outcome of chain verification.
type VerifyReport struct {
	OK       bool   `json:"ok"`
	Records  int    `json:"records"`
	BrokenAt int    `json:"brokenAt,omitempty"`
	Detail   string `json:"detail,omitempty"`
	Path     string `json:"path"`
}
