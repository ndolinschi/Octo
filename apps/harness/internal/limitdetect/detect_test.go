package limitdetect

import (
	"encoding/json"
	"net/http"
	"regexp"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 31, 14, 0, 0, 0, time.UTC)

func TestDetectFixtures(t *testing.T) {
	weekly := regexp.MustCompile(`(?i)weekly limit`)
	cases := []struct {
		name   string
		in     Input
		kind   Kind
		trans  bool // transient kinds
		reset  bool
		reason string
	}{
		{
			name: "negative plain limit word",
			in:   Input{Messages: []string{"The API documents mention a rate limit parameter."}},
			kind: KindNone,
		},
		{
			name: "claude usage limit text",
			in:   Input{Messages: []string{"You've hit your usage limit. Resets at 3pm."}, Now: t0},
			kind: KindPlanLimit, reason: "You've hit your usage limit. Resets at 3pm.",
		},
		{
			name: "usage limit reached variant",
			in:   Input{Messages: []string{"Error: usage limit has been reached for this account."}},
			kind: KindPlanLimit,
		},
		{
			name: "manifest weekly pattern",
			in:   Input{Messages: []string{"Request failed"}, Data: json.RawMessage(`{"error":{"message":"You've hit your weekly limit"}}`), Patterns: []*regexp.Regexp{weekly}},
			kind: KindPlanLimit,
		},
		{
			name: "structured rate_limit with reset",
			in:   Input{Data: json.RawMessage(`{"errorKind":"rate_limit","rateLimit":{"resetsAt":"2026-12-31T16:00:00Z"}}`)},
			kind: KindPlanLimit, reset: true, reason: "usage limit reached",
		},
		{
			name: "quota exhausted code",
			in:   Input{Codes: []string{"QUOTA_EXHAUSTED"}, Messages: []string{"quota"}},
			kind: KindPlanLimit,
		},
		{
			name: "bare http 429",
			in:   Input{Status: http.StatusTooManyRequests, Messages: []string{"Upstream provider rate limit reached"}},
			kind: KindTransientRate, trans: true,
		},
		{
			name: "rate limit exceeded code only",
			in:   Input{Codes: []string{"RATE_LIMIT_EXCEEDED"}, Messages: []string{"slow down"}},
			kind: KindTransientRate, trans: true,
		},
		{
			name: "anthropic rate_limit_error json",
			in:   Input{Data: json.RawMessage(`{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`)},
			kind: KindTransientRate, trans: true,
		},
		{
			name: "429 with plan pattern is plan",
			in:   Input{Status: http.StatusTooManyRequests, Messages: []string{"You've hit your usage limit"}},
			kind: KindPlanLimit,
		},
		{
			name: "http 529 overloaded",
			in:   Input{Status: 529, Messages: []string{"Overloaded"}},
			kind: KindOverloaded, trans: true, reason: "service overloaded",
		},
		{
			name: "overloaded_error type",
			in:   Input{Data: json.RawMessage(`{"type":"error","error":{"type":"overloaded_error","message":"try again"}}`)},
			kind: KindOverloaded, trans: true,
		},
		{
			name: "agent_error 529",
			in:   Input{Status: 529, Messages: []string{"Overloaded"}},
			kind: KindOverloaded, trans: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.in.Now.IsZero() {
				tc.in.Now = t0
			}
			got := Detect(tc.in)
			if got.Kind != tc.kind {
				t.Fatalf("kind = %v, want %v (reason %q)", got.Kind, tc.kind, got.Reason)
			}
			if tc.kind == KindNone {
				return
			}
			isTrans := got.Kind == KindTransientRate || got.Kind == KindOverloaded
			if isTrans != tc.trans {
				t.Fatalf("transient kinds mismatch: kind=%v trans=%v want %v", got.Kind, isTrans, tc.trans)
			}
			if tc.reset && got.ResetsAt == nil {
				t.Fatal("expected resetsAt")
			}
			if tc.reason != "" && got.Reason != tc.reason {
				t.Fatalf("reason = %q, want %q", got.Reason, tc.reason)
			}
		})
	}
}

func TestParseResetFromText(t *testing.T) {
	now := time.Date(2026, 12, 31, 14, 30, 0, 0, time.FixedZone("EST", -5*3600))
	got := parseResetFromText("You've hit your usage limit. Resets at 3pm", now)
	if got == nil {
		t.Fatal("nil reset")
	}
	local := got.In(now.Location())
	if local.Hour() != 15 || local.Minute() != 0 {
		t.Fatalf("reset = %v, want 3pm local", local)
	}
}
