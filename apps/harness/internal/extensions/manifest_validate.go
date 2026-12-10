package extensions

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

func validatePluginID(id string) error {
	if !pluginIDPattern.MatchString(id) ||
		strings.Contains(id, "..") ||
		strings.Contains(id, "._") ||
		strings.HasSuffix(id, ".") {
		return fmt.Errorf("%w: invalid plugin id %q", ErrManifestInvalid, id)
	}
	if reservedPluginIDs[id] {
		return fmt.Errorf("%w: plugin id %q is reserved", ErrManifestInvalid, id)
	}
	return nil
}

func validateName(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || utf8.RuneCountInString(name) > 80 {
		return fmt.Errorf("%w: name must be 1..80 characters", ErrManifestInvalid)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return fmt.Errorf("%w: name contains control characters", ErrManifestInvalid)
		}
	}
	return nil
}

func validatePermissions(perms []string) error {
	seen := make(map[string]bool, len(perms))
	for _, p := range perms {
		if !allowedPermissions[p] {
			return fmt.Errorf("%w: unknown permission %q", ErrManifestInvalid, p)
		}
		if seen[p] {
			return fmt.Errorf("%w: duplicate permission %q", ErrManifestInvalid, p)
		}
		seen[p] = true
	}
	return nil
}

func validateBackend(b *BackendSpec, rootDir string) error {
	if b.Runtime != "process" {
		return fmt.Errorf("%w: backend.runtime must be \"process\"", ErrManifestInvalid)
	}
	if strings.TrimSpace(b.Command) == "" || strings.ContainsRune(b.Command, '\x00') {
		return fmt.Errorf("%w: backend.command is required", ErrManifestInvalid)
	}
	if strings.Contains(b.Command, "..") || strings.ContainsRune(b.Command, '\\') || strings.HasPrefix(b.Command, "/") || strings.ContainsRune(b.Command, ':') {
		return fmt.Errorf("%w: unsafe backend.command %q", ErrManifestInvalid, b.Command)
	}
	if strings.ContainsRune(b.Command, '/') {
		cleanCmd, err := cleanSubpath(b.Command, "backend/")
		if err != nil {
			return fmt.Errorf("%w: backend.command %v", ErrManifestInvalid, err)
		}
		if rootDir != "" {
			if err := checkFileConfined(rootDir, cleanCmd); err != nil {
				return err
			}
		}
	}
	for _, a := range b.Args {
		if strings.Contains(a, "..") || strings.ContainsRune(a, '\x00') {
			return fmt.Errorf("%w: backend.args must not contain \"..\"", ErrManifestInvalid)
		}
	}
	if b.TimeoutMs < 0 {
		return fmt.Errorf("%w: backend.timeoutMs must be >= 0", ErrManifestInvalid)
	}
	if b.ConfigSchema != "" {
		clean, err := cleanSubpath(b.ConfigSchema, "backend/")
		if err != nil || !strings.HasSuffix(clean, ".json") {
			return fmt.Errorf("%w: backend.configSchema must be a relative .json file under backend/", ErrManifestInvalid)
		}
		if rootDir != "" {
			if err := checkFileConfined(rootDir, clean); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateFrontend(m *Manifest, rootDir string) error {
	f := m.Frontend
	cleanEntry, err := cleanSubpath(f.Entry, "frontend/")
	if err != nil || (!strings.HasSuffix(cleanEntry, ".js") && !strings.HasSuffix(cleanEntry, ".mjs")) {
		return fmt.Errorf("%w: frontend.entry must be a .js or .mjs file under frontend/", ErrManifestInvalid)
	}
	if rootDir != "" {
		if err := checkFileConfined(rootDir, cleanEntry); err != nil {
			return err
		}
	}
	for _, s := range f.Styles {
		cleanCSS, err := cleanSubpath(s, "frontend/")
		if err != nil || !strings.HasSuffix(cleanCSS, ".css") {
			return fmt.Errorf("%w: frontend.styles entry %q must be a .css file under frontend/", ErrManifestInvalid, s)
		}
		if rootDir != "" {
			if err := checkFileConfined(rootDir, cleanCSS); err != nil {
				return err
			}
		}
	}
	if len(f.Slots) > 0 && !m.HasPermission(PermUISlots) {
		return fmt.Errorf("%w: frontend.slots requires %q permission", ErrManifestInvalid, PermUISlots)
	}
	seenSlots := make(map[string]bool, len(f.Slots))
	for _, slot := range f.Slots {
		if !allowedSlots[slot] {
			return fmt.Errorf("%w: unsupported frontend slot %q", ErrManifestInvalid, slot)
		}
		if seenSlots[slot] {
			return fmt.Errorf("%w: duplicate frontend slot %q", ErrManifestInvalid, slot)
		}
		seenSlots[slot] = true
	}
	if len(f.Panels) > 0 && !m.HasPermission(PermUIPanel) && !m.HasPermission(PermUISlots) {
		return fmt.Errorf("%w: frontend.panels requires %q or %q permission", ErrManifestInvalid, PermUIPanel, PermUISlots)
	}
	seenPanels := make(map[string]bool, len(f.Panels))
	for _, p := range f.Panels {
		if !panelIDPattern.MatchString(p.ID) || strings.Contains(p.ID, "..") {
			return fmt.Errorf("%w: invalid panel id %q", ErrManifestInvalid, p.ID)
		}
		if err := validateName(p.Title); err != nil {
			return fmt.Errorf("%w: panel %q title invalid", ErrManifestInvalid, p.ID)
		}
		if seenPanels[p.ID] {
			return fmt.Errorf("%w: duplicate panel id %q", ErrManifestInvalid, p.ID)
		}
		seenPanels[p.ID] = true
	}
	return nil
}

func validateHooks(m *Manifest) error {
	if len(m.MiddlewareHooks) > 0 && m.Backend == nil {
		return fmt.Errorf("%w: middlewareHooks requires a backend", ErrManifestInvalid)
	}
	seen := make(map[string]bool, len(m.MiddlewareHooks))
	for i := range m.MiddlewareHooks {
		h := &m.MiddlewareHooks[i]
		if !middleware.ValidHook(h.Hook) {
			return fmt.Errorf("%w: unknown middleware hook %q", ErrManifestInvalid, h.Hook)
		}
		if seen[h.Hook] {
			return fmt.Errorf("%w: duplicate middleware hook %q", ErrManifestInvalid, h.Hook)
		}
		seen[h.Hook] = true
		if !m.HasPermission("middleware:" + h.Hook) {
			return fmt.Errorf("%w: hook %q requires %q permission", ErrManifestInvalid, h.Hook, "middleware:"+h.Hook)
		}
		if h.FailMode == "" {
			h.FailMode = middleware.FailOpen
		}
		if h.FailMode != middleware.FailOpen && h.FailMode != middleware.FailClosed {
			return fmt.Errorf("%w: invalid failMode %q on hook %q", ErrManifestInvalid, h.FailMode, h.Hook)
		}
		if h.FailMode == middleware.FailClosed && !m.HasPermission(PermMiddlewareHardGate) {
			return fmt.Errorf("%w: failMode \"closed\" on hook %q requires %q permission", ErrManifestInvalid, h.Hook, PermMiddlewareHardGate)
		}
		if h.TimeoutMs < 0 {
			return fmt.Errorf("%w: negative timeoutMs on hook %q", ErrManifestInvalid, h.Hook)
		}
	}
	return nil
}

func cleanSubpath(p, requiredPrefix string) (string, error) {
	if p == "" || strings.ContainsRune(p, '\x00') || strings.ContainsRune(p, '\\') || strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("invalid relative path %q", p)
	}
	if len(p) >= 2 && p[1] == ':' {
		return "", fmt.Errorf("invalid drive path %q", p)
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." || seg == "." || seg == "" {
			return "", fmt.Errorf("unsafe path segment in %q", p)
		}
	}
	clean := path.Clean(p)
	if !strings.HasPrefix(clean, requiredPrefix) || len(clean) <= len(requiredPrefix) {
		return "", fmt.Errorf("path %q must stay under %s", p, requiredPrefix)
	}
	return clean, nil
}

func checkFileConfined(rootDir, relPath string) error {
	realRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return fmt.Errorf("%w: root dir unavailable: %v", ErrManifestInvalid, err)
	}
	target := filepath.Join(realRoot, filepath.FromSlash(relPath))
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return fmt.Errorf("%w: referenced file %q not found", ErrManifestInvalid, relPath)
	}
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("%w: file %q escapes plugin root", ErrManifestInvalid, relPath)
	}
	fi, err := os.Stat(realTarget)
	if err != nil || !fi.Mode().IsRegular() {
		return fmt.Errorf("%w: %q must be a regular file", ErrManifestInvalid, relPath)
	}
	return nil
}
