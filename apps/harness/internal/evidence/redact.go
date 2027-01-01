package evidence

import (
	"strings"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
)

const maxArgvParts = 32
const maxArgvRunes = 240

// Canary for tests; must never appear in evidence output.
const TestCanarySecret = "EVIDENCE_CANARY_SECRET_please_never_leak"

var redactNextFlag = map[string]bool{
	"-p": true, "--password": true, "-H": true, "--header": true, "--user": true,
	"-u": true, "--api-key": true, "--token": true, "--secret": true,
}

// RedactText scrubs one string field (reason, path, cwd).
func RedactText(s string) string {
	if s == "" {
		return s
	}
	return truncateRunes(diag.Scrub(s), maxArgvRunes*2)
}

// RedactArgv splits command into shell words, redacts secrets, and caps size.
func RedactArgv(command string) []string {
	command = strings.TrimSpace(command)
	if command == "" {
		return nil
	}
	stage := firstPipelineStage(command)
	parts := splitShellWords(stage)
	parts = redactFlagValues(parts)
	out := make([]string, 0, min(len(parts), maxArgvParts))
	for _, p := range parts {
		if len(out) >= maxArgvParts {
			break
		}
		p = truncateRunes(diag.Scrub(p), maxArgvRunes)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func firstPipelineStage(command string) string {
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(command); i++ {
		c := command[i]
		if escaped {
			escaped = false
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			}
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inDouble = false
			}
			continue
		}
		switch c {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '|':
			return strings.TrimSpace(command[:i])
		}
	}
	return command
}

// splitShellWords uses the approval lexer for simple commands; otherwise quote-aware words.
func splitShellWords(stage string) []string {
	if words, ok := approval.Tokens(stage); ok && len(words) > 0 {
		return words
	}
	return lexicalWords(stage)
}

func lexicalWords(command string) []string {
	var words []string
	var cur strings.Builder
	have := false
	flush := func() {
		if have {
			words = append(words, cur.String())
			cur.Reset()
			have = false
		}
	}
	rs := []rune(command)
	for i := 0; i < len(rs); i++ {
		c := rs[i]
		switch c {
		case '\'':
			j := i + 1
			for j < len(rs) && rs[j] != '\'' {
				j++
			}
			if j > len(rs) {
				j = len(rs)
			}
			cur.WriteString(string(rs[i+1 : min(j, len(rs))]))
			have = true
			i = j
		case '"':
			j := i + 1
			for ; j < len(rs) && rs[j] != '"'; j++ {
				if rs[j] == '\\' && j+1 < len(rs) {
					j++
				}
				cur.WriteRune(rs[j])
			}
			have = true
			i = j
		case ' ', '\t':
			flush()
		default:
			cur.WriteRune(c)
			have = true
		}
	}
	flush()
	return words
}

func redactFlagValues(words []string) []string {
	out := make([]string, len(words))
	copy(out, words)
	for i := 0; i < len(out); i++ {
		key := strings.TrimLeft(out[i], "-")
		if redactNextFlag[out[i]] || redactNextFlag["--"+key] {
			if i+1 < len(out) {
				var b strings.Builder
				j := i + 1
				for j < len(out) && !strings.HasPrefix(out[j], "-") {
					if b.Len() > 0 {
						b.WriteByte(' ')
					}
					b.WriteString(out[j])
					j++
				}
				out[i+1] = diag.Scrub(b.String())
				for k := i + 2; k < j; k++ {
					out[k] = ""
				}
				i = j - 1
			}
			continue
		}
		out[i] = diag.Scrub(out[i])
		if strings.EqualFold(out[i], "Bearer") && i+1 < len(out) {
			out[i+1] = "[redacted]"
			i++
		}
	}
	return compactWords(out)
}

func compactWords(words []string) []string {
	var out []string
	for _, w := range words {
		if w != "" {
			out = append(out, w)
		}
	}
	return out
}

func sanitizeInput(in *Input) {
	in.Reason = RedactText(in.Reason)
	in.Cwd = RedactText(in.Cwd)
	for i, p := range in.Paths {
		in.Paths[i] = RedactText(p)
	}
	for i, a := range in.CommandArgv {
		in.CommandArgv[i] = truncateRunes(diag.Scrub(a), maxArgvRunes)
	}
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
