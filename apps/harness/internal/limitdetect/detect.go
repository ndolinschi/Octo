// Package limitdetect classifies agent limit and overload signals from structured
// errors and plain text (CLI stderr, JSON-RPC messages, stream-json error objects).
//
// Policy (orchestrator limit fallback):
//   - KindPlanLimit — the billing plan's cap: triggers opt-in agent fallback.
//   - KindTransientRate — a bare HTTP 429 or rate_limit_error with no plan-limit
//     sign: fail the turn; do not record the agent as "at limit"; no fallback.
//   - KindOverloaded — HTTP 529 or overloaded_error: retry the same agent with
//     backoff first; if overload persists, treat like a plan limit for fallback.
package limitdetect

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// Kind is how the harness should react to a matched signal.
type Kind int

const (
	KindNone Kind = iota
	KindPlanLimit
	KindTransientRate
	KindOverloaded
)

// Result is the outcome of Detect. Reason is a short human line for UI/handoff
// (for example "usage limit reached" or "service overloaded").
type Result struct {
	Kind     Kind
	ResetsAt *time.Time
	Reason   string
}

func (r Result) Hit() bool { return r.Kind != KindNone }

// Input collects every field an ACP error, RPC refusal or log line may carry.
// Patterns are manifest limitPatterns plus BuiltinPlanPatterns when detecting
// plan limits from free text.
type Input struct {
	Messages []string
	Codes    []string
	Status   int
	Data     json.RawMessage
	Patterns []*regexp.Regexp
	Now      time.Time
}

var (
	quotaCodes = []string{"QUOTA_EXHAUSTED"}
	rateCodes  = []string{"RATE_LIMIT_EXCEEDED"}

	builtinPlanPatterns = mustCompile([]string{
		`(?i)you['’]ve hit your (usage|session|weekly|opus) limit`,
		`(?i)\busage limit (?:has been )?reached\b`,
		`(?i)\bhit your usage limit\b`,
	})
	resetInText = regexp.MustCompile(`(?i)\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b`)
)

func mustCompile(src []string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, len(src))
	for i, s := range src {
		out[i] = regexp.MustCompile(s)
	}
	return out
}

// Detect applies the rules documented in acp-orchestrator.md, extended for
// overloaded_error / HTTP 529 and common CLI limit copy. It is safe to call
// with empty input (returns KindNone).
func Detect(in Input) Result {
	var f fields
	f.messages = append([]string(nil), in.Messages...)
	f.codes = append([]string(nil), in.Codes...)
	f.status = in.Status
	f.now = in.Now
	if f.now.IsZero() {
		f.now = time.Now().UTC()
	}
	f.read(in.Data)

	if k, reason := f.structured(); k != KindNone {
		return Result{Kind: k, ResetsAt: f.resetsAt, Reason: reason}
	}
	if f.planPattern(append(in.Patterns, builtinPlanPatterns...)) {
		reason := firstLimitLine(f.messages)
		if reason == "" {
			reason = "usage limit reached"
		}
		if f.resetsAt == nil {
			f.resetsAt = parseResetFromMessages(f.messages, f.now)
		}
		return Result{Kind: KindPlanLimit, ResetsAt: f.resetsAt, Reason: reason}
	}
	if f.hasCode(rateCodes) || f.status == http.StatusTooManyRequests || f.errorType == "rate_limit_error" {
		return Result{Kind: KindTransientRate, ResetsAt: f.resetsAt, Reason: "rate limited"}
	}
	return Result{}
}

type fields struct {
	kind      string
	errorType string
	codes     []string
	status    int
	messages  []string
	resetsAt  *time.Time
	now       time.Time
}

func (f *fields) structured() (Kind, string) {
	switch {
	case f.kind == "rate_limit", f.hasCode(quotaCodes):
		return KindPlanLimit, "usage limit reached"
	case f.status == 529, f.errorType == "overloaded_error", f.hasCode([]string{"overloaded_error", "OVERLOADED"}):
		return KindOverloaded, "service overloaded"
	}
	return KindNone, ""
}

func (f *fields) planPattern(extra []*regexp.Regexp) bool {
	for _, re := range extra {
		for _, m := range f.messages {
			if m != "" && re.MatchString(m) {
				return true
			}
		}
	}
	return false
}

func (f *fields) hasCode(codes []string) bool {
	for _, c := range f.codes {
		for _, want := range codes {
			if strings.EqualFold(strings.TrimSpace(c), want) {
				return true
			}
		}
	}
	return false
}

func firstLimitLine(msgs []string) string {
	for _, m := range msgs {
		m = strings.TrimSpace(m)
		if m != "" {
			if len(m) > 240 {
				m = m[:240] + "…"
			}
			return m
		}
	}
	return ""
}

// parseResetFromMessages reads "resets at 3pm" / "resets 15:04" style hints.
func parseResetFromMessages(msgs []string, now time.Time) *time.Time {
	for _, m := range msgs {
		if t := parseResetFromText(m, now); t != nil {
			return t
		}
	}
	return nil
}

func parseResetFromText(s string, now time.Time) *time.Time {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		u := t.UTC()
		return &u
	}
	sm := resetInText.FindStringSubmatch(s)
	if len(sm) < 2 {
		return nil
	}
	hour := atoi(sm[1])
	min := 0
	if len(sm) > 2 && sm[2] != "" {
		min = atoi(sm[2])
	}
	ampm := ""
	if len(sm) > 3 {
		ampm = strings.ToLower(sm[3])
	}
	if ampm == "pm" && hour < 12 {
		hour += 12
	}
	if ampm == "am" && hour == 12 {
		hour = 0
	}
	loc := now.Location()
	candidate := time.Date(now.Year(), now.Month(), now.Day(), hour, min, 0, 0, loc)
	if !candidate.After(now) {
		candidate = candidate.Add(24 * time.Hour)
	}
	u := candidate.UTC()
	return &u
}

func atoi(s string) int {
	n := 0
	for _, r := range s {
		if r < '0' || r > '9' {
			return 0
		}
		n = n*10 + int(r-'0')
	}
	return n
}
