package diag

import (
	"regexp"
	"strings"
)

// scrubHoldBack is how many trailing bytes StreamScrub keeps so a secret split
// across chunks is still matched by Scrub.
const scrubHoldBack = 256

// partialSecretSuffix is a trailing substring that might be the start of a
// token Scrub would redact; short PTY lines with no such suffix publish at once.
var partialSecretSuffix = regexp.MustCompile(`(?i)(?:bearer\s+|basic\s+|github_pat_|ghp_|gho_|ghu_|ghs_|ghr_|glpat_|fk-|sk-|pk-|xai-|AKIA)[-_A-Za-z0-9]*$`)

// StreamScrub redacts credential-like text from a byte stream chunk by chunk.
type StreamScrub struct {
	hold string
}

// Write returns the portion of chunk that is safe to publish now.
func (s *StreamScrub) Write(chunk []byte) []byte {
	if len(chunk) == 0 {
		return nil
	}
	text := Scrub(s.hold + string(chunk))
	keep := scrubHoldBack
	if len(text) <= keep {
		if safeToPublishShort(text) {
			s.hold = ""
			return []byte(text)
		}
		s.hold = text
		return nil
	}
	cut := len(text) - keep
	for cut > 0 && cut < len(text) && text[cut]&0xC0 == 0x80 {
		cut--
	}
	s.hold = text[cut:]
	return []byte(text[:cut])
}

// Flush publishes what was still held back.
func (s *StreamScrub) Flush() []byte {
	if s.hold == "" {
		return nil
	}
	out := []byte(Scrub(s.hold))
	s.hold = ""
	return out
}

func safeToPublishShort(text string) bool {
	if text == "" {
		return false
	}
	if partialSecretSuffix.MatchString(text) {
		return false
	}
	last := text[len(text)-1]
	switch last {
	case ' ', '\n', '\r', '\t':
		return true
	}
	return strings.ContainsAny(string(last), `?:!.,;'"<>]})`)
}
