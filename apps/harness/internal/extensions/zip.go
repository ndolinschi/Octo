package extensions

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
)

// Hardened zip extraction caps.
const (
	MaxZipSize           = 25 << 20
	MaxUncompressedTotal = 100 << 20
	MaxSingleFile        = 25 << 20
	MaxEntries           = 500
	MaxPathDepth         = 16
	MaxBombRatio         = 100
	BombThreshold        = 1 << 20
)

// ExtractResult summarizes a validated plugin archive unpacked into a staging dir.
type ExtractResult struct {
	Manifest     Manifest
	ConfigSchema json.RawMessage
	StagingDir   string
	Files        []string
}

// CheckLegacyConflict returns ErrLegacyConflict if a legacy manifest already
// occupies {dataDir}/plugins/{pluginID}/plugin.json.
func CheckLegacyConflict(dataDir, pluginID string) error {
	if dataDir == "" || pluginID == "" {
		return nil
	}
	legacy := filepath.Join(dataDir, "plugins", pluginID, "plugin.json")
	if _, err := os.Stat(legacy); err == nil {
		return fmt.Errorf("%w: %s already exists", ErrLegacyConflict, legacy)
	}
	return nil
}

// ExtractZip safely unpacks zipBytes into stagingDir, enforcing path, mode,
// size, entry-count, duplicate, and compression-ratio limits before validating
// plugin.json against the unpacked tree.
func ExtractZip(zipBytes []byte, stagingDir string) (ExtractResult, error) {
	if int64(len(zipBytes)) > MaxZipSize {
		return ExtractResult{}, fmt.Errorf("%w: archive is %d bytes (limit %d)", ErrZipTooLarge, len(zipBytes), MaxZipSize)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return ExtractResult{}, fmt.Errorf("%w: %v", ErrZipInvalid, err)
	}
	if len(zr.File) == 0 {
		return ExtractResult{}, fmt.Errorf("%w: archive is empty", ErrZipInvalid)
	}
	if len(zr.File) > MaxEntries {
		return ExtractResult{}, fmt.Errorf("%w: archive has %d entries (limit %d)", ErrZipTooLarge, len(zr.File), MaxEntries)
	}
	if err := os.MkdirAll(stagingDir, 0o700); err != nil {
		return ExtractResult{}, err
	}
	realStaging, err := filepath.EvalSymlinks(stagingDir)
	if err != nil {
		return ExtractResult{}, err
	}

	seen := make(map[string]bool, len(zr.File))
	var files []string
	var totalWritten int64
	hasManifest := false

	for _, f := range zr.File {
		clean, isRootDir, err := validateZipEntryPath(f)
		if err != nil {
			return ExtractResult{}, err
		}
		if isRootDir {
			continue
		}
		if seen[clean] {
			return ExtractResult{}, fmt.Errorf("%w: duplicate entry %q", ErrZipInvalid, clean)
		}
		seen[clean] = true

		if err := validateZipEntryMode(f); err != nil {
			return ExtractResult{}, err
		}

		target := filepath.Join(realStaging, filepath.FromSlash(clean))
		if err := ensureWithin(realStaging, target); err != nil {
			return ExtractResult{}, err
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o700); err != nil {
				return ExtractResult{}, wrapZipPathErr(err)
			}
			continue
		}

		n, err := extractZipFile(f, clean, target, MaxUncompressedTotal-totalWritten)
		if err != nil {
			return ExtractResult{}, err
		}
		totalWritten += n
		files = append(files, clean)
		if clean == "plugin.json" {
			hasManifest = true
		}
	}

	if !hasManifest {
		return ExtractResult{}, fmt.Errorf("%w: missing plugin.json at archive root", ErrManifestInvalid)
	}

	rawManifest, err := os.ReadFile(filepath.Join(realStaging, "plugin.json"))
	if err != nil {
		return ExtractResult{}, fmt.Errorf("%w: read plugin.json: %v", ErrManifestInvalid, err)
	}
	m, err := ParseAndValidate(rawManifest, realStaging)
	if err != nil {
		return ExtractResult{}, err
	}

	var schema json.RawMessage
	if m.Backend != nil && m.Backend.ConfigSchema != "" {
		rawSchema, err := os.ReadFile(filepath.Join(realStaging, filepath.FromSlash(m.Backend.ConfigSchema)))
		if err != nil {
			return ExtractResult{}, fmt.Errorf("%w: read configSchema: %v", ErrManifestInvalid, err)
		}
		var obj map[string]any
		if err := json.Unmarshal(rawSchema, &obj); err != nil {
			return ExtractResult{}, fmt.Errorf("%w: configSchema must be a JSON object: %v", ErrManifestInvalid, err)
		}
		schema = json.RawMessage(bytes.TrimSpace(rawSchema))
	}

	return ExtractResult{
		Manifest:     m,
		ConfigSchema: schema,
		StagingDir:   stagingDir,
		Files:        files,
	}, nil
}

func validateZipEntryPath(f *zip.File) (string, bool, error) {
	raw := f.Name
	if raw == "" || strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') || strings.HasPrefix(raw, "/") {
		return "", false, fmt.Errorf("%w: invalid entry path %q", ErrZipPathTraversal, raw)
	}
	if len(raw) >= 2 && raw[1] == ':' {
		return "", false, fmt.Errorf("%w: drive prefix in %q", ErrZipPathTraversal, raw)
	}
	trimmed := strings.TrimSuffix(raw, "/")
	if (raw == "." || raw == "./") && f.FileInfo().IsDir() {
		return ".", true, nil
	}
	segs := strings.Split(trimmed, "/")
	if len(segs) > MaxPathDepth {
		return "", false, fmt.Errorf("%w: entry %q exceeds depth %d", ErrZipInvalid, raw, MaxPathDepth)
	}
	for _, s := range segs {
		if s == ".." || s == "." || s == "" {
			return "", false, fmt.Errorf("%w: unsafe segment in %q", ErrZipPathTraversal, raw)
		}
	}
	clean := path.Clean(trimmed)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", false, fmt.Errorf("%w: unsafe cleaned path %q", ErrZipPathTraversal, raw)
	}
	return clean, false, nil
}

func validateZipEntryMode(f *zip.File) error {
	mode := f.Mode()
	if mode&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: symlinks are forbidden (%q)", ErrZipInvalid, f.Name)
	}
	if mode&(os.ModeDevice|os.ModeNamedPipe|os.ModeSocket|os.ModeCharDevice|os.ModeIrregular) != 0 {
		return fmt.Errorf("%w: special files are forbidden (%q)", ErrZipInvalid, f.Name)
	}
	return nil
}

func ensureWithin(root, target string) error {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("%w: %q escapes staging root", ErrZipPathTraversal, target)
	}
	return nil
}

func extractZipFile(f *zip.File, cleanPath, target string, remainingTotal int64) (int64, error) {
	if isSuspiciousRatio(f.UncompressedSize64, f.CompressedSize64) {
		return 0, fmt.Errorf("%w: entry %q exceeds compression ratio limit", ErrZipBomb, cleanPath)
	}
	if f.UncompressedSize64 > MaxSingleFile {
		return 0, fmt.Errorf("%w: entry %q exceeds %d bytes", ErrZipTooLarge, cleanPath, MaxSingleFile)
	}
	if remainingTotal <= 0 {
		return 0, fmt.Errorf("%w: total uncompressed size exceeds %d bytes", ErrZipTooLarge, MaxUncompressedTotal)
	}

	limit := min(int64(MaxSingleFile), remainingTotal)
	rc, err := f.Open()
	if err != nil {
		return 0, fmt.Errorf("%w: open entry %q: %v", ErrZipInvalid, cleanPath, err)
	}
	defer func() { _ = rc.Close() }()

	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return 0, wrapZipPathErr(err)
	}

	perm := os.FileMode(0o600)
	if strings.HasPrefix(cleanPath, "backend/") && f.Mode()&0o100 != 0 {
		perm = 0o700
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return 0, wrapZipPathErr(err)
	}
	n, copyErr := io.Copy(out, io.LimitReader(rc, limit+1))
	closeErr := out.Close()
	if copyErr != nil {
		return 0, fmt.Errorf("%w: extract %q: %v", ErrZipInvalid, cleanPath, copyErr)
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if isSuspiciousRatio(uint64(n), f.CompressedSize64) {
		return 0, fmt.Errorf("%w: entry %q expanded past ratio limit", ErrZipBomb, cleanPath)
	}
	if n > limit {
		if n > MaxSingleFile {
			return 0, fmt.Errorf("%w: entry %q exceeds %d bytes", ErrZipTooLarge, cleanPath, MaxSingleFile)
		}
		return 0, fmt.Errorf("%w: total uncompressed size exceeds %d bytes", ErrZipTooLarge, MaxUncompressedTotal)
	}
	return n, nil
}

func wrapZipPathErr(err error) error {
	if errors.Is(err, syscall.ENOTDIR) || errors.Is(err, syscall.EISDIR) || errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("%w: %v", ErrZipInvalid, err)
	}
	return err
}

func isSuspiciousRatio(uncompressed, compressed uint64) bool {
	if uncompressed <= BombThreshold {
		return false
	}
	if compressed == 0 {
		return true
	}
	return uncompressed/compressed > MaxBombRatio
}
