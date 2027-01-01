package agentlogin

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
)

// Prompt is a structured login hint parsed from PTY output (device URL and code).
type Prompt struct {
	Kind     string `json:"kind,omitempty"`
	URL      string `json:"url,omitempty"`
	UserCode string `json:"user_code,omitempty"`
}

const (
	promptKeep              = 24_000
	deviceCodeContextWindow = 120
)

var (
	ansiRe            = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
	urlRe             = regexp.MustCompile(`https?://[^\s"'<>\]\x1b]+`)
	deviceCodeRe      = regexp.MustCompile(`\b([A-Z0-9]{4}-[A-Z0-9]{4})\b`)
	codeContextWordRe = regexp.MustCompile(`(?i)\b(code|device|verification|one[- ]time)\b`)
	codeContextURLRe  = regexp.MustCompile(`(?i)(github\.com/login/device|microsoft\.com/devicelogin|/device)`)
)

// StreamParser turns login PTY output into prompts and redacted bytes.
type StreamParser struct {
	kind  string
	plain strings.Builder
	last  Prompt
	scrub diag.StreamScrub
}

func NewStreamParser(kind string) *StreamParser {
	return &StreamParser{kind: strings.TrimSpace(kind)}
}

func (p *StreamParser) Feed(chunk []byte) (redacted []byte, prompts []Prompt) {
	if len(chunk) == 0 {
		return nil, nil
	}
	redacted = p.scrub.Write(chunk)
	p.plain.WriteString(stripANSI(string(chunk)))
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

// Flush returns any redacted output still held back for chunk boundaries.
func (p *StreamParser) Flush() []byte { return p.scrub.Flush() }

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
	for _, m := range deviceCodeRe.FindAllStringSubmatchIndex(upper, -1) {
		if len(m) < 4 {
			continue
		}
		code := upper[m[2]:m[3]]
		if !deviceCodeInContext(text, m[2]) {
			continue
		}
		last = code
	}
	return last
}

func deviceCodeInContext(text string, codeStart int) bool {
	start := codeStart - deviceCodeContextWindow
	if start < 0 {
		start = 0
	}
	end := codeStart + deviceCodeContextWindow
	if end > len(text) {
		end = len(text)
	}
	window := text[start:end]
	if codeContextWordRe.MatchString(window) {
		return true
	}
	return codeContextURLRe.MatchString(window)
}
