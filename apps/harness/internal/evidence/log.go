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
	seq      uint64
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
	if err := l.loadChainState(); err != nil && !os.IsNotExist(err) {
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
		noteAppendFailure(err)
		return
	}
	l.seq++
	l.prevHash = rec.Hash
	if err := l.writeHeadLocked(rec.Hash, l.seq); err != nil {
		noteAppendFailure(err)
	}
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
			return nil
		}
		return err
	}
	if fi.Size()+extra <= l.maxBytes {
		return nil
	}
	if _, err := os.Stat(l.rotated(l.maxFiles)); err == nil {
		_ = os.Remove(l.rotated(l.maxFiles))
	}
	for i := l.maxFiles - 1; i >= 1; i-- {
		from := l.rotated(i)
		if _, err := os.Stat(from); err != nil {
			continue
		}
		_ = os.Rename(from, l.rotated(i+1))
	}
	_ = os.Rename(l.path, l.rotated(1))
	// prevHash stays the tail hash of the rotated file; the next record chains across files.
	return nil
}

func (l *Log) rotated(n int) string {
	return fmt.Sprintf("%s.%d", l.path, n)
}

func (l *Log) loadChainState() error {
	all, err := l.allRecordsChrono()
	if err != nil {
		return err
	}
	if len(all) == 0 {
		l.prevHash = genesisHash
		l.seq = 0
		return nil
	}
	last := all[len(all)-1]
	if last.Hash == "" {
		return errors.New("evidence: tail record missing hash")
	}
	l.prevHash = last.Hash
	l.seq = uint64(len(all))
	h, err := l.loadHead()
	if err != nil {
		return err
	}
	if h.Seq > 0 && h.Seq > l.seq {
		l.seq = h.Seq
	}
	return nil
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
	p, missing, err := l.chronoPathsDetailed()
	if err != nil {
		return nil, err
	}
	_ = missing
	return p, nil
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
	rep, err := VerifyPaths(l.path, l.maxFiles)
	if err != nil {
		return rep, err
	}
	rep.AppendFailures = AppendFailures()
	head, err := l.loadHead()
	if err != nil {
		rep.HeadOK = false
		rep.Detail = "head read: " + err.Error()
		return rep, nil
	}
	if head.Hash != "" && rep.Records > 0 {
		all, err := l.allRecordsChrono()
		if err == nil && len(all) > 0 && all[len(all)-1].Hash != head.Hash {
			rep.OK = false
			rep.HeadOK = false
			rep.Detail = "head hash disagrees with log tail"
			return rep, nil
		}
	}
	rep.HeadOK = true
	rep.HeadSeq = head.Seq
	return rep, nil
}

// VerifyPaths checks hash chains across rotated files (newest rotation number first).
func VerifyPaths(active string, maxFiles int) (VerifyReport, error) {
	st := VerifyReport{Path: active}
	l := &Log{path: active, maxFiles: maxFiles}
	paths, gaps, err := l.chronoPathsDetailed()
	if err != nil {
		return st, err
	}
	if len(gaps) > 0 {
		st.Detail = fmt.Sprintf("missing rotation segment(s): %v", gaps)
		return st, nil
	}
	prev := genesisHash
	idx := 0
	var prevFile string
	for _, fp := range paths {
		recs, err := readFileRecords(fp)
		if err != nil {
			return st, err
		}
		for i, rec := range recs {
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
				if prevFile != "" && i == 0 {
					st.Detail = fmt.Sprintf("chain break across files %s -> %s", prevFile, fp)
				} else {
					st.Detail = "prevHash chain broken"
				}
				return st, nil
			}
			prev = rec.Hash
		}
		prevFile = fp
	}
	st.OK = true
	st.Records = idx
	return st, nil
}

func (l *Log) chronoPathsDetailed() (paths []string, missing []int, err error) {
	dir := filepath.Dir(l.path)
	base := filepath.Base(l.path)
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil, err
	}
	var nums []int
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
		nums = append(nums, n)
	}
	if len(nums) == 0 {
		if hasActive {
			return []string{l.path}, nil, nil
		}
		return nil, nil, nil
	}
	minN, maxN := nums[0], nums[0]
	for _, n := range nums {
		if n < minN {
			minN = n
		}
		if n > maxN {
			maxN = n
		}
	}
	present := make(map[int]bool, len(nums))
	for _, n := range nums {
		present[n] = true
	}
	for n := minN; n <= maxN; n++ {
		if !present[n] {
			missing = append(missing, n)
		}
	}
	sort.Slice(nums, func(i, j int) bool { return nums[i] > nums[j] })
	out := make([]string, 0, len(nums)+1)
	for _, n := range nums {
		out = append(out, l.rotated(n))
	}
	if hasActive {
		out = append(out, l.path)
	}
	return out, missing, nil
}

// VerifyReport is the outcome of chain verification.
type VerifyReport struct {
	OK             bool   `json:"ok"`
	Records        int    `json:"records"`
	BrokenAt       int    `json:"brokenAt,omitempty"`
	Detail         string `json:"detail,omitempty"`
	Path           string `json:"path"`
	HeadOK         bool   `json:"headOk,omitempty"`
	HeadSeq        uint64 `json:"headSeq,omitempty"`
	AppendFailures uint64 `json:"appendFailures"`
}
