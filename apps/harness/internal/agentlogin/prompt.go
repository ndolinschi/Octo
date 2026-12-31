package agentlogin

import (
	"net/url"
	"regexp"
	"strings"
)

// Prompt is a structured login hint parsed from PTY output (device URL and code).
type Prompt struct {
	Kind     string `json:"kind,omitempty"`
	URL      string `json:"url,omitempty"`
	UserCode string `json:"user_code,omitempty"`
}

const promptKeep = 24_000

var (
	ansiRe       = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	urlRe        = regexp.MustCompile(`https?://[^\s"'<>\]\x1b]+`)
	deviceCodeRe = regexp.MustCompile(`\b([A-Z0-9]{4}-[A-Z0-9]{4})\b`)
	secretRes    = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(ghp_[a-zA-Z0-9]{20,})\b`),
		regexp.MustCompile(`(?i)\b(github_pat_[a-zA-Z0-9_]{20,})\b`),
		regexp.MustCompile(`(?i)\b(gho_[a-zA-Z0-9]{20,})\b`),
		regexp.MustCompile(`(?i)\b(ghu_[a-zA-Z0-9]{20,})\b`),
		regexp.MustCompile(`(?i)\b(ghs_[a-zA-Z0-9]{20,})\b`),
		regexp.MustCompile(`(?i)\b(ghr_[a-zA-Z0-9]{20,})\b`),
		regexp.MustCompile(`(?i)\b(sk-[a-zA-Z0-9_-]{16,})\b`),
		regexp.MustCompile(`(?i)\b(xai-[a-zA-Z0-9_-]{16,})\b`),
		regexp.MustCompile(`(?i)\b(ANTHROPIC_API_KEY[=:]\s*)\S+`),
		regexp.MustCompile(`(?i)\b(FACTORY_API_KEY[=:]\s*)\S+`),
	}
)

// StreamParser turns login PTY output into prompts and redacted bytes.
type StreamParser struct {
	kind  string
	plain strings.Builder
	last  Prompt
}

func NewStreamParser(kind string) *StreamParser {
	return &StreamParser{kind: strings.TrimSpace(kind)}
}

func (p *StreamParser) Feed(chunk []byte) (redacted []byte, prompts []Prompt) {
	if len(chunk) == 0 {
		return chunk, nil
	}
	redacted = redactSecrets(chunk)
	p.plain.WriteString(stripANSI(string(redacted)))
	if p.plain.Len() > promptKeep {
		tail := p.plain.String()
		p.plain.Reset()
		p.plain.WriteString(tail[len(tail)-promptKeep:])
	}
	if pr, ok := p.parseLatest(); ok && pr != p.last {
		p.last = pr
		prompts = []Prompt{pr}
	}
	return redacted, prompts
}

func (p *StreamParser) parseLatest() (Prompt, bool) {
	text := p.plain.String()
	var pr Prompt
	if u := newestURL(text); u != "" {
		pr.URL = u
	}
	if c := newestDeviceCode(text); c != "" {
		pr.UserCode = c
	}
	if pr.URL == "" && pr.UserCode == "" {
		return Prompt{}, false
	}
	pr.Kind = p.kind
	if pr.Kind == "" {
		switch {
		case pr.UserCode != "" && pr.URL != "":
			pr.Kind = "device_code"
		case pr.UserCode != "":
			pr.Kind = "device_code"
		default:
			pr.Kind = "browser"
		}
	}
	return pr, true
}

func stripANSI(s string) string { return ansiRe.ReplaceAllString(s, "") }

func newestURL(text string) string {
	var last string
	for _, m := range urlRe.FindAllString(text, -1) {
		raw := strings.TrimRight(m, ".,;:!?)}]")
		u, err := url.Parse(raw)
		if err != nil || u.Host == "" {
			continue
		}
		last = raw
	}
	return last
}

func newestDeviceCode(text string) string {
	upper := strings.ToUpper(text)
	var last string
	for _, m := range deviceCodeRe.FindAllStringSubmatch(upper, -1) {
		if len(m) < 2 {
			continue
		}
		last = m[1]
	}
	return last
}

func redactSecrets(chunk []byte) []byte {
	s := string(chunk)
	for _, re := range secretRes {
		s = re.ReplaceAllString(s, "[redacted]")
	}
	return []byte(s)
}
