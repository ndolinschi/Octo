package codemode

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

// auditCanary must never appear in formatted run_code JSON (see TestAuditRedaction_CanaryNeverLeaks).
const auditCanary = "sk-CANARY_AUDIT_9bbe_0123456789abcdef"

func TestAuditRedaction_Table(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		fn   func() string
	}{
		{
			name: "sensitive key no preview",
			fn: func() string {
				raw := json.RawMessage(`{"api_key":"` + auditCanary + `"}`)
				return redactArgsPreview(raw, 512)
			},
		},
		{
			name: "long content key",
			fn: func() string {
				long := strings.Repeat("X", 80) + auditCanary
				raw := json.RawMessage(`{"content":"` + long + `"}`)
				return redactArgsPreview(raw, 512)
			},
		},
		{
			name: "headers array",
			fn: func() string {
				raw := json.RawMessage(`{"headers":[{"name":"Authorization","value":"Bearer ` + auditCanary + `"},{"name":"X-Trace","value":"ok"}]}`)
				return redactArgsPreview(raw, 1024)
			},
		},
		{
			name: "env string list",
			fn: func() string {
				raw := json.RawMessage(`{"env":["AUTHOR=` + auditCanary + `","PATH=/bin"]}`)
				return redactArgsPreview(raw, 1024)
			},
		},
		{
			name: "command curl bearer",
			fn: func() string {
				raw := json.RawMessage(`{"command":"curl -H 'Authorization: Bearer ` + auditCanary + `' https://example.com"}`)
				return redactArgsPreview(raw, 1024)
			},
		},
		{
			name: "url query token",
			fn: func() string {
				raw := json.RawMessage(`{"url":"https://ex.com/hook?token=` + auditCanary + `&t=1"}`)
				return redactArgsPreview(raw, 1024)
			},
		},
		{
			name: "author field preserved shape",
			fn: func() string {
				raw := json.RawMessage(`{"author":"Jane Doe","title":"hi"}`)
				return redactArgsPreview(raw, 256)
			},
		},
		{
			name: "auth field redacted",
			fn: func() string {
				raw := json.RawMessage(`{"auth":"` + auditCanary + `"}`)
				return redactArgsPreview(raw, 256)
			},
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := tc.fn()
			assertNoCanary(t, got, tc.name)
			if tc.name == "author field preserved shape" && !strings.Contains(got, "Jane Doe") {
				t.Fatalf("author should remain visible, got %q", got)
			}
			if tc.name == "sensitive key no preview" && strings.Contains(got, "preview:") {
				t.Fatalf("must not include sensitive previews, got %q", got)
			}
		})
	}
}

func TestAuditRedaction_ReasonAndSummaryScrubbed(t *testing.T) {
	t.Parallel()
	row := APICallRecord{
		ArgsPreview:   `{"command":"Bearer ` + auditCanary + `"}`,
		Reason:        "failed: token " + auditCanary,
		ResultSummary: "stderr Bearer " + auditCanary,
	}
	finalizeAPICallRecord(&row)
	assertNoCanary(t, row.Reason, "reason")
	assertNoCanary(t, row.ResultSummary, "summary")
	assertNoCanary(t, row.ArgsPreview, "args")
}

func TestAuditRedaction_CanaryNeverLeaks(t *testing.T) {
	t.Parallel()
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		return ToolOutcome{Output: "stdout contains " + auditCanary}, nil
	})
	snippet := "const out = await octo.shell.run(\"curl -H 'Authorization: Bearer " + auditCanary + " http://x\");\nreturn out + \" tail\";\n"
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     snippet,
		Builtins: append(sampleBuiltins(), ToolDescriptor{Name: "web_fetch"}),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("unexpected run error: %v", err)
	}
	out := FormatRunCodeToolResult(res, DefaultMaxOutputBytes)
	assertNoCanary(t, out, "full JSON")
}

func assertNoCanary(t *testing.T, s, ctx string) {
	t.Helper()
	if strings.Contains(s, auditCanary) {
		t.Fatalf("%s: canary secret leaked in %q", ctx, s)
	}
}
