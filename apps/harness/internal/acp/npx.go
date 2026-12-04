package acp

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const npxInitTimeout = 120 * time.Second

var (
	npxCorruptionSignal = regexp.MustCompile(`(?i)\b(ENOTEMPTY|EEXIST|ENOENT|ECOMPROMISED|ENOTDIR)\b|Cannot find module`)
	npxHex16            = regexp.MustCompile(`^[0-9a-fA-F]{16}$`)
	npxSingleQuoted     = regexp.MustCompile(`'([^'\r\n]+)'`)
	npxCacheSubpath     = regexp.MustCompile(`[/\\]_npx[/\\]([0-9a-fA-F]{16})(?:[/\\]|$)`)
	npxUnquotedToken    = regexp.MustCompile(`((?:[A-Za-z]:)?[^\s'"\r\n]+[/\\]_npx[/\\][0-9a-fA-F]{16})(?:[/\\]|$|[\s'")])`)
)

// npxValueFlags are npm-exec/npx options that take the following argv element
// as their value so positional package detection skips that value.
var npxValueFlags = map[string]bool{
	"-c":           true,
	"--call":       true,
	"--cache":      true,
	"--registry":   true,
	"--userconfig": true,
	"--prefix":     true,
	"-w":           true,
	"--workspace":  true,
	"--shell":      true,
	"--npm-path":   true,
}

type npxGate struct {
	mu    sync.Mutex
	locks map[string]chan struct{}
}

var defaultNPXGate npxGate

func (g *npxGate) acquire(ctx context.Context, key string) (func(), error) {
	g.mu.Lock()
	if g.locks == nil {
		g.locks = make(map[string]chan struct{})
	}
	sem, ok := g.locks[key]
	if !ok {
		sem = make(chan struct{}, 1)
		g.locks[key] = sem
	}
	g.mu.Unlock()

	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// IsNPXCommand reports whether command invokes the npx runner.
func IsNPXCommand(command string) bool {
	base := strings.ToLower(filepath.Base(strings.TrimSpace(command)))
	return base == "npx" || base == "npx.cmd" || base == "npx.exe"
}

func npxPackageKey(command string, args []string) (string, bool) {
	if !IsNPXCommand(command) {
		return "", false
	}
	var pkgs []string
	var positional string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			if len(pkgs) == 0 && positional == "" && i+1 < len(args) {
				positional = args[i+1]
			}
			break
		}
		if pkg, ok := strings.CutPrefix(arg, "--package="); ok {
			if pkg != "" {
				pkgs = append(pkgs, pkg)
			}
			continue
		}
		if pkg, ok := strings.CutPrefix(arg, "-p="); ok {
			if pkg != "" {
				pkgs = append(pkgs, pkg)
			}
			continue
		}
		if arg == "-p" || arg == "--package" {
			if i+1 < len(args) && args[i+1] != "" {
				pkgs = append(pkgs, args[i+1])
			}
			i++
			continue
		}
		if strings.HasPrefix(arg, "-") {
			if !strings.Contains(arg, "=") && npxValueFlags[arg] && i+1 < len(args) {
				i++
			}
			continue
		}
		if positional == "" {
			positional = arg
		}
	}
	if len(pkgs) == 0 && positional != "" {
		pkgs = []string{positional}
	}
	if len(pkgs) == 0 {
		return "", false
	}
	return strings.Join(pkgs, "\n"), true
}

// CorruptNPXCacheDir returns the specific _npx/<16-hex> cache directory named
// in an npm/npx cache-corruption error (ENOTEMPTY, ENOENT, EEXIST, etc.).
func CorruptNPXCacheDir(text string) (string, bool) {
	if !npxCorruptionSignal.MatchString(text) {
		return "", false
	}
	for _, m := range npxSingleQuoted.FindAllStringSubmatch(text, -1) {
		if dir, ok := extractNPXEntryDir(m[1]); ok {
			return dir, true
		}
	}
	for _, seg := range npmPathSegments(text) {
		if dir, ok := extractNPXEntryDir(seg); ok {
			return dir, true
		}
	}
	for _, m := range npxUnquotedToken.FindAllStringSubmatch(text, -1) {
		if dir, ok := safeNPXEntryDir(m[1]); ok {
			return dir, true
		}
	}
	return "", false
}

func npmPathSegments(text string) []string {
	var out []string
	prefixes := []string{"npm error path ", "npm error dest ", "npm ERR! path ", "npm ERR! dest "}
	terminators := []string{" npm error ", " npm ERR! ", "\n", "\r", ")"}
	for _, pref := range prefixes {
		rest := text
		for {
			idx := strings.Index(rest, pref)
			if idx < 0 {
				break
			}
			seg := rest[idx+len(pref):]
			end := len(seg)
			for _, term := range terminators {
				if j := strings.Index(seg, term); j >= 0 && j < end {
					end = j
				}
			}
			if s := strings.TrimSpace(seg[:end]); s != "" {
				out = append(out, s)
			}
			rest = seg[end:]
		}
	}
	return out
}

func extractNPXEntryDir(candidate string) (string, bool) {
	loc := npxCacheSubpath.FindStringSubmatchIndex(candidate)
	if loc == nil {
		return "", false
	}
	// loc[3] is the end index of the 16-hex hash directory name.
	return safeNPXEntryDir(candidate[:loc[3]])
}

func safeNPXEntryDir(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	for _, part := range strings.Split(strings.ReplaceAll(raw, "\\", "/"), "/") {
		if part == ".." {
			return "", false
		}
	}
	clean := filepath.Clean(raw)
	if !filepath.IsAbs(clean) {
		return "", false
	}
	if !npxHex16.MatchString(filepath.Base(clean)) {
		return "", false
	}
	parent := filepath.Dir(clean)
	if filepath.Base(parent) != "_npx" {
		return "", false
	}
	if filepath.Dir(parent) == parent {
		return "", false
	}
	return clean, true
}

func removeCorruptNPXCacheDir(dir string) error {
	clean, ok := safeNPXEntryDir(dir)
	if !ok {
		return os.ErrInvalid
	}
	parentInfo, err := os.Lstat(filepath.Dir(clean))
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if parentInfo.Mode()&os.ModeSymlink != 0 || !parentInfo.IsDir() {
		return os.ErrInvalid
	}
	info, err := os.Lstat(clean)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return os.ErrInvalid
	}
	return os.RemoveAll(clean)
}

func startNPX(ctx context.Context, spec Spec, pkg string) (*Client, error) {
	release, err := defaultNPXGate.acquire(ctx, pkg)
	if err != nil {
		return nil, err
	}
	defer release()

	c, err := startOnce(ctx, spec, npxInitTimeout)
	if err == nil || ctx.Err() != nil {
		return c, err
	}
	cacheDir, ok := CorruptNPXCacheDir(err.Error())
	if !ok {
		return nil, err
	}
	slog.Warn("acp: removing damaged npx cache entry and retrying", "agent", spec.Name, "package", pkg, "dir", cacheDir)
	if rmErr := removeCorruptNPXCacheDir(cacheDir); rmErr != nil {
		slog.Warn("acp: could not remove damaged npx cache entry", "agent", spec.Name, "dir", cacheDir, "err", rmErr)
		return nil, err
	}
	return startOnce(ctx, spec, npxInitTimeout)
}
