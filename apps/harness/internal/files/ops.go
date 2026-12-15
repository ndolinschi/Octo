package files

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

const (
	newDirMode      fs.FileMode = 0o755
	maxSearchBytes  int64       = 512 << 10
	maxSearchFiles              = 10_000
	maxPreviewRunes             = 160
)

var (
	// ErrExists reports that a create or rename target already exists.
	ErrExists = errors.New("files: already exists")
)

var skipSearchDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	"target":       true,
	"dist":         true,
	"build":        true,
	".next":        true,
	".turbo":       true,
	".svelte-kit":  true,
	"vendor":       true,
	".venv":        true,
	"__pycache__":  true,
}

// SearchMatch is a single filename or content search match inside a folder root.
type SearchMatch struct {
	Path    string `json:"path"`
	Line    int    `json:"line,omitempty"`
	Column  int    `json:"column,omitempty"`
	Preview string `json:"preview,omitempty"`
}

// Mkdir creates a directory (and missing parents) at rel under root.
// Refuses empty paths, traversal, symlink escape, and paths inside .git.
func Mkdir(root, rel string) (string, error) {
	if strings.TrimSpace(rel) == "" {
		return "", ErrInvalidPath
	}
	abs, clean, err := resolveWrite(root, rel)
	if err != nil {
		return "", err
	}
	if clean == "" {
		return "", ErrInvalidPath
	}
	if _, err := os.Lstat(abs); err == nil {
		return "", ErrExists
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	if err := os.MkdirAll(abs, newDirMode); err != nil {
		return "", err
	}
	return clean, nil
}

// Rename moves a file or folder from fromRel to toRel within root.
// Refuses empty paths, .git paths, traversal, symlink escape, and overwriting an existing target.
func Rename(root, fromRel, toRel string) (string, error) {
	if strings.TrimSpace(fromRel) == "" || strings.TrimSpace(toRel) == "" {
		return "", ErrInvalidPath
	}
	fromAbs, fromClean, err := resolveWrite(root, fromRel)
	if err != nil {
		return "", err
	}
	toAbs, toClean, err := resolveWrite(root, toRel)
	if err != nil {
		return "", err
	}
	if fromClean == "" || toClean == "" {
		return "", ErrInvalidPath
	}
	if fromClean == toClean {
		return toClean, nil
	}
	if _, err := os.Lstat(fromAbs); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	if _, err := os.Lstat(toAbs); err == nil {
		return "", ErrExists
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	parent := filepath.Dir(toAbs)
	if fi, err := os.Stat(parent); err != nil || !fi.IsDir() {
		if err == nil || errors.Is(err, fs.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	if err := os.Rename(fromAbs, toAbs); err != nil {
		return "", err
	}
	return toClean, nil
}

// Delete removes a file or directory tree at rel under root.
// Refuses the root itself, .git paths, traversal, and symlink escape.
func Delete(root, rel string) (string, error) {
	if strings.TrimSpace(rel) == "" {
		return "", ErrInvalidPath
	}
	abs, clean, err := resolveWrite(root, rel)
	if err != nil {
		return "", err
	}
	if clean == "" {
		return "", ErrInvalidPath
	}
	if _, err := os.Lstat(abs); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	if err := os.RemoveAll(abs); err != nil {
		return "", err
	}
	return clean, nil
}

// Search searches files under root by filename (mode "name") or line content (mode "content").
func Search(root, query, mode string, limit int) ([]SearchMatch, error) {
	return SearchContext(context.Background(), root, query, mode, limit)
}

// SearchContext searches files under root by filename (mode "name") or line
// content (mode "content"), aborting promptly when ctx is cancelled.
func SearchContext(ctx context.Context, root, query, mode string, limit int) ([]SearchMatch, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if mode == "" {
		mode = "name"
	}
	if mode != "name" && mode != "content" {
		return nil, ErrInvalidPath
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if mode == "content" && q == "" {
		return []SearchMatch{}, nil
	}
	absRoot, _, err := resolve(root, "")
	if err != nil {
		return nil, err
	}
	if mode == "name" {
		return searchByName(ctx, absRoot, q, limit)
	}
	return searchByContent(ctx, absRoot, q, limit)
}

type scoredPath struct {
	path  string
	score int
}

func relativeSlashPath(absRoot, rootPrefix, p string) (string, bool) {
	if strings.HasPrefix(p, rootPrefix) {
		rel := p[len(rootPrefix):]
		if filepath.Separator != '/' {
			rel = filepath.ToSlash(rel)
		}
		return rel, true
	}
	rel, err := filepath.Rel(absRoot, p)
	if err != nil {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func rootTrimPrefix(absRoot string) string {
	if strings.HasSuffix(absRoot, string(filepath.Separator)) {
		return absRoot
	}
	return absRoot + string(filepath.Separator)
}

func searchByName(ctx context.Context, absRoot, q string, limit int) ([]SearchMatch, error) {
	var hits []scoredPath
	seen := 0
	rootPrefix := rootTrimPrefix(absRoot)
	qASCII := isASCIIString(q)
	qBytes := []byte(q)
	guard := local.NewWalkGuard(absRoot)
	if guard.RootProtected() {
		return []SearchMatch{}, nil
	}

	err := filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == absRoot {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if skipSearchDirs[name] || guard.IsProtected(p, false) {
				return filepath.SkipDir
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		seen++
		if seen&63 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		if seen > maxSearchFiles {
			return filepath.SkipAll
		}
		rel, ok := relativeSlashPath(absRoot, rootPrefix, p)
		if !ok {
			return nil
		}
		if q == "" {
			hits = append(hits, scoredPath{path: rel, score: 0})
			if len(hits) >= limit*4 {
				return filepath.SkipAll
			}
			return nil
		}
		score := -1
		if qASCII && isASCIIString(rel) {
			switch {
			case asciiEqualFold(name, q):
				score = 0
			case asciiHasPrefixFold(name, q):
				score = 1
			case indexFoldASCIIString(name, qBytes) >= 0:
				score = 2
			case indexFoldASCIIString(rel, qBytes) >= 0:
				score = 3
			case asciiFuzzySubseqFold(rel, q):
				score = 4
			}
		} else {
			lowRel := strings.ToLower(rel)
			lowBase := lowRel
			if slash := strings.LastIndexByte(lowRel, '/'); slash >= 0 {
				lowBase = lowRel[slash+1:]
			}
			switch {
			case lowBase == q:
				score = 0
			case strings.HasPrefix(lowBase, q):
				score = 1
			case strings.Contains(lowBase, q):
				score = 2
			case strings.Contains(lowRel, q):
				score = 3
			case fuzzySubseq(lowRel, q):
				score = 4
			}
		}
		if score >= 0 {
			hits = append(hits, scoredPath{path: rel, score: score})
		}
		return nil
	})
	if err != nil && !errors.Is(err, filepath.SkipAll) {
		return nil, err
	}
	slices.SortFunc(hits, func(a, b scoredPath) int {
		if a.score != b.score {
			return a.score - b.score
		}
		if len(a.path) != len(b.path) {
			return len(a.path) - len(b.path)
		}
		return strings.Compare(a.path, b.path)
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	out := make([]SearchMatch, len(hits))
	for i, h := range hits {
		out[i] = SearchMatch{Path: h.path}
	}
	return out, nil
}

func fuzzySubseq(haystack, needle string) bool {
	if needle == "" {
		return true
	}
	j := 0
	for i := 0; i < len(haystack) && j < len(needle); i++ {
		if haystack[i] == needle[j] {
			j++
		}
	}
	return j == len(needle)
}

func asciiLower(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func isASCIIBytes(b []byte) bool {
	i := 0
	for ; i+8 <= len(b); i += 8 {
		if binary.LittleEndian.Uint64(b[i:])&0x8080808080808080 != 0 {
			return false
		}
	}
	for ; i < len(b); i++ {
		if b[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func asciiEqualFold(s, lowerNeedle string) bool {
	if len(s) != len(lowerNeedle) {
		return false
	}
	for i := 0; i < len(s); i++ {
		if asciiLower(s[i]) != lowerNeedle[i] {
			return false
		}
	}
	return true
}

func asciiHasPrefixFold(s, lowerNeedle string) bool {
	if len(s) < len(lowerNeedle) {
		return false
	}
	for i := 0; i < len(lowerNeedle); i++ {
		if asciiLower(s[i]) != lowerNeedle[i] {
			return false
		}
	}
	return true
}

func asciiFuzzySubseqFold(s, lowerNeedle string) bool {
	if lowerNeedle == "" {
		return true
	}
	j := 0
	for i := 0; i < len(s) && j < len(lowerNeedle); i++ {
		if asciiLower(s[i]) == lowerNeedle[j] {
			j++
		}
	}
	return j == len(lowerNeedle)
}

func indexFoldASCIIString(haystack string, lowerNeedle []byte) int {
	n := len(lowerNeedle)
	if n == 0 {
		return 0
	}
	if n > len(haystack) {
		return -1
	}
	c0 := lowerNeedle[0]
	u0 := c0
	hasUpper := c0 >= 'a' && c0 <= 'z'
	if hasUpper {
		u0 = c0 - ('a' - 'A')
	}
	limit := len(haystack) - n
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b != c0 && (!hasUpper || b != u0) {
			continue
		}
		match := true
		for j := 1; j < n; j++ {
			if asciiLower(haystack[i+j]) != lowerNeedle[j] {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}

func indexFoldASCII(haystack, lowerNeedle []byte) int {
	n := len(lowerNeedle)
	if n == 0 {
		return 0
	}
	if n > len(haystack) {
		return -1
	}
	c0 := lowerNeedle[0]
	limit := len(haystack) - n
	if c0 < 'a' || c0 > 'z' {
		for i := 0; i <= limit; {
			off := bytes.IndexByte(haystack[i:limit+1], c0)
			if off < 0 {
				return -1
			}
			pos := i + off
			match := true
			for j := 1; j < n; j++ {
				if asciiLower(haystack[pos+j]) != lowerNeedle[j] {
					match = false
					break
				}
			}
			if match {
				return pos
			}
			i = pos + 1
		}
		return -1
	}
	u0 := c0 - ('a' - 'A')
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b != c0 && b != u0 {
			continue
		}
		match := true
		for j := 1; j < n; j++ {
			if asciiLower(haystack[i+j]) != lowerNeedle[j] {
				match = false
				break
			}
		}
		if match {
			return i
		}
	}
	return -1
}

func readBoundedInto(f *os.File, buf []byte, maxBytes int64) ([]byte, error) {
	buf = buf[:0]
	limit := int(maxBytes) + 1
	for {
		if len(buf) == cap(buf) {
			if len(buf) >= limit {
				return buf, nil
			}
			nextCap := min(max(cap(buf)*2, 8<<10), limit)
			if nextCap <= cap(buf) {
				nextCap = limit
			}
			grown := make([]byte, len(buf), nextCap)
			copy(grown, buf)
			buf = grown
		}
		n, err := f.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if len(buf) >= limit {
			return buf, nil
		}
		if err == io.EOF {
			return buf, nil
		}
		if err != nil {
			return buf, err
		}
	}
}

type contentJob struct {
	idx  int
	path string
}

type indexedMatch struct {
	idx   int
	match SearchMatch
}

func searchByContent(ctx context.Context, absRoot, q string, limit int) ([]SearchMatch, error) {
	guard := local.NewWalkGuard(absRoot)
	if guard.RootProtected() {
		return []SearchMatch{}, nil
	}
	rootPrefix := rootTrimPrefix(absRoot)
	qASCII := isASCIIString(q)
	qBytes := []byte(q)

	workers := min(max(runtime.GOMAXPROCS(0), 1), 4)
	scanCtx, cancelScan := context.WithCancel(ctx)
	defer cancelScan()

	jobs := make(chan contentJob, workers*16)
	var (
		mu       sync.Mutex
		found    []indexedMatch
		foundCnt atomic.Int64
		wg       sync.WaitGroup
	)
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			readBuf := make([]byte, 0, 64<<10)
			for job := range jobs {
				if scanCtx.Err() != nil {
					return
				}
				f, err := os.Open(job.path)
				if err != nil {
					continue
				}
				data, readErr := readBoundedInto(f, readBuf, maxSearchBytes)
				_ = f.Close()
				if cap(data) > cap(readBuf) {
					readBuf = data[:0]
				}
				if readErr != nil || len(data) == 0 || int64(len(data)) > maxSearchBytes {
					continue
				}
				if bytes.IndexByte(data, 0) >= 0 {
					continue
				}
				asciiData := isASCIIBytes(data)
				if qASCII && asciiData {
					if indexFoldASCII(data, qBytes) < 0 {
						continue
					}
				} else if !asciiData && !utf8.Valid(data) {
					continue
				}

				var rel string
				relReady := false
				var localHits []indexedMatch
				lineNo := 0
				for pos := 0; pos < len(data); {
					lineNo++
					relNL := bytes.IndexByte(data[pos:], '\n')
					var line []byte
					if relNL < 0 {
						line = data[pos:]
						pos = len(data)
					} else {
						line = data[pos : pos+relNL]
						pos += relNL + 1
					}
					if len(line) > 0 && line[len(line)-1] == '\r' {
						line = line[:len(line)-1]
					}
					idx := -1
					if qASCII && (asciiData || isASCIIBytes(line)) {
						idx = indexFoldASCII(line, qBytes)
					} else {
						idx = strings.Index(strings.ToLower(string(line)), q)
					}
					if idx < 0 {
						continue
					}
					if !relReady {
						var ok bool
						rel, ok = relativeSlashPath(absRoot, rootPrefix, job.path)
						if !ok {
							break
						}
						relReady = true
					}
					localHits = append(localHits, indexedMatch{
						idx: job.idx,
						match: SearchMatch{
							Path:    rel,
							Line:    lineNo,
							Column:  idx + 1,
							Preview: trimPreviewBytes(line),
						},
					})
					if len(localHits) >= limit {
						break
					}
				}
				if len(localHits) > 0 {
					mu.Lock()
					found = append(found, localHits...)
					mu.Unlock()
					if int(foundCnt.Add(int64(len(localHits)))) >= limit {
						cancelScan()
						return
					}
				}
			}
		}()
	}

	seen := 0
	walkErr := filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p == absRoot {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if skipSearchDirs[name] || guard.IsProtected(p, false) {
				return filepath.SkipDir
			}
			if scanCtx.Err() != nil {
				return filepath.SkipAll
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		seen++
		if seen > maxSearchFiles {
			return filepath.SkipAll
		}
		fi, err := d.Info()
		if err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 || fi.Size() > maxSearchBytes {
			return nil
		}
		select {
		case jobs <- contentJob{idx: seen, path: p}:
		case <-scanCtx.Done():
			return filepath.SkipAll
		}
		return nil
	})
	close(jobs)
	wg.Wait()

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if walkErr != nil && !errors.Is(walkErr, filepath.SkipAll) {
		return nil, walkErr
	}
	slices.SortFunc(found, func(a, b indexedMatch) int {
		if a.idx != b.idx {
			return a.idx - b.idx
		}
		if a.match.Line != b.match.Line {
			return a.match.Line - b.match.Line
		}
		return a.match.Column - b.match.Column
	})
	if len(found) > limit {
		found = found[:limit]
	}
	out := make([]SearchMatch, len(found))
	for i, m := range found {
		out[i] = m.match
	}
	return out, nil
}

func trimPreviewBytes(line []byte) string {
	b := bytes.TrimSpace(line)
	if len(b) <= maxPreviewRunes {
		return string(b)
	}
	n := 0
	for i := 0; i < len(b); {
		if n == maxPreviewRunes {
			return string(b[:i]) + "…"
		}
		if b[i] < utf8.RuneSelf {
			i++
		} else {
			_, sz := utf8.DecodeRune(b[i:])
			i += sz
		}
		n++
	}
	return string(b)
}
