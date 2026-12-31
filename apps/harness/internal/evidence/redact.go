package evidence

import (
	"strings"
	"unicode/utf8"
)

const maxArgvParts = 32
const maxArgvRunes = 240

// RedactArgv splits command into argv-like parts with secrets removed and length capped.
// Env values are never included; callers must not pass environment maps here.
func RedactArgv(command string) []string {
	command = strings.TrimSpace(command)
	if command == "" {
		return nil
	}
	parts, err := SplitCommand(command)
	if err != nil {
		parts = strings.Fields(command)
	}
	out := make([]string, 0, min(len(parts), maxArgvParts))
	for _, p := range parts {
		if len(out) >= maxArgvParts {
			break
		}
		p = redactToken(p)
		p = truncateRunes(p, maxArgvRunes)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// SplitCommand uses the shell lexer when available; falls back to fields.
func SplitCommand(command string) ([]string, error) {
	// bash -n does not split; use Go's minimal split for pipelines we log.
	if !strings.Contains(command, "|") && !strings.Contains(command, "&") {
		f := strings.Fields(command)
		if len(f) > 0 {
			return f, nil
		}
	}
	// Best-effort: one stage for logging.
	return strings.Fields(command), nil
}

func redactToken(tok string) string {
	low := strings.ToLower(tok)
	if strings.Contains(low, "token") || strings.Contains(low, "secret") || strings.Contains(low, "password") {
		return "[redacted]"
	}
	if strings.HasPrefix(tok, "Bearer ") {
		return "Bearer [redacted]"
	}
	if i := strings.IndexByte(tok, '='); i > 0 {
		key := strings.ToLower(tok[:i])
		if strings.Contains(key, "key") || strings.Contains(key, "token") || strings.Contains(key, "secret") {
			return tok[:i+1] + "[redacted]"
		}
	}
	return tok
}

func truncateRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	n := 0
	for i := range s {
		if n == max {
			return s[:i] + "…"
		}
		n++
	}
	return s
}

// PrivilegedCommand reports whether command is not on the read-only allow-list
// or uses elevation / full-shell escapes. See docs/evidence.md.
func PrivilegedCommand(command string, readOnlyOK func(string) bool) bool {
	command = strings.TrimSpace(command)
	if command == "" {
		return false
	}
	low := strings.ToLower(command)
	for _, prefix := range []string{"sudo ", "sudo\t", "su ", "doas ", "pkexec "} {
		if strings.HasPrefix(low, prefix) {
			return true
		}
	}
	if readOnlyOK != nil && readOnlyOK(command) {
		return false
	}
	return true
}
