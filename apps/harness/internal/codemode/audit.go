package codemode

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

const (
	defaultAuditHeadEntries     = 25
	defaultAuditTailEntries     = 25
	defaultAuditArgsPreviewByte = 240
)

// CallOutcome is the normalized result of one binding invocation.
type CallOutcome string

const (
	CallOutcomeOK        CallOutcome = "ok"
	CallOutcomeError     CallOutcome = "error"
	CallOutcomeBlocked   CallOutcome = "blocked"
	CallOutcomeInFlight  CallOutcome = "in_flight"
	CallOutcomeCancelled CallOutcome = "cancelled"
)

// APICallRecord is one entry in the per-run_code audit log.
type APICallRecord struct {
	Seq           int         `json:"seq"`
	Method        string      `json:"method"`
	ArgsPreview   string      `json:"argsPreview,omitempty"`
	StartedAt     time.Time   `json:"startedAt"`
	DurationMs    int64       `json:"durationMs,omitempty"`
	Outcome       CallOutcome `json:"outcome"`
	Reason        string      `json:"reason,omitempty"`
	ResultSummary string      `json:"resultSummary,omitempty"`
}

// APICallLog is the capped ordered audit log returned with run_code results.
type APICallLog struct {
	Total   int             `json:"total"`
	Dropped int             `json:"dropped"`
	Entries []APICallRecord `json:"entries"`
}

type auditLimits struct {
	head    int
	tail    int
	argsMax int
	active  map[int]struct{}
}

type callRecorder struct {
	mu      sync.Mutex
	limits  auditLimits
	seq     int
	records []APICallRecord
	pending []*pendingCall
}

type pendingCall struct {
	seq     int
	method  string
	args    string
	started time.Time
}

func newCallRecorder(l Limits) *callRecorder {
	r := l.Resolved()
	head, tail := r.AuditLogHead, r.AuditLogTail
	if head <= 0 {
		head = defaultAuditHeadEntries
	}
	if tail <= 0 {
		tail = defaultAuditTailEntries
	}
	argsMax := r.AuditArgsPreviewBytes
	if argsMax <= 0 {
		argsMax = defaultAuditArgsPreviewByte
	}
	return &callRecorder{
		limits: auditLimits{head: head, tail: tail, argsMax: argsMax, active: make(map[int]struct{})},
	}
}

func (rec *callRecorder) begin(method string, rawArgs json.RawMessage) int {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	rec.seq++
	seq := rec.seq
	pc := &pendingCall{
		seq:     seq,
		method:  method,
		args:    redactArgsPreview(rawArgs, rec.limits.argsMax),
		started: time.Now().UTC(),
	}
	rec.pending = append(rec.pending, pc)
	rec.limits.active[seq] = struct{}{}
	return seq
}

func (rec *callRecorder) finish(seq int, out ToolOutcome, invokeErr error) {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	delete(rec.limits.active, seq)
	var pc *pendingCall
	for i, p := range rec.pending {
		if p.seq == seq {
			pc = p
			rec.pending = append(rec.pending[:i], rec.pending[i+1:]...)
			break
		}
	}
	if pc == nil {
		return
	}
	rec.records = append(rec.records, rec.buildRecord(pc, out, invokeErr, false))
}

func (rec *callRecorder) flushInFlight(reason CallOutcome, detail string) {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	for _, pc := range rec.pending {
		row := APICallRecord{
			Seq:         pc.seq,
			Method:      pc.method,
			ArgsPreview: pc.args,
			StartedAt:   pc.started,
			DurationMs:  time.Since(pc.started).Milliseconds(),
			Outcome:     reason,
			Reason:      sanitizeAuditReason(detail),
		}
		finalizeAPICallRecord(&row)
		rec.records = append(rec.records, row)
	}
	rec.pending = nil
	rec.limits.active = make(map[int]struct{})
}

func (rec *callRecorder) buildRecord(pc *pendingCall, out ToolOutcome, invokeErr error, inFlight bool) APICallRecord {
	dur := out.DurationMs
	if dur == 0 && !pc.started.IsZero() {
		dur = time.Since(pc.started).Milliseconds()
	}
	row := APICallRecord{
		Seq:         pc.seq,
		Method:      pc.method,
		ArgsPreview: pc.args,
		StartedAt:   pc.started,
		DurationMs:  dur,
	}
	if inFlight {
		row.Outcome = CallOutcomeInFlight
		finalizeAPICallRecord(&row)
		return row
	}
	if invokeErr != nil {
		row.Outcome = CallOutcomeError
		row.Reason = sanitizeAuditReason(invokeErr.Error())
		finalizeAPICallRecord(&row)
		return row
	}
	if out.Blocked || out.Aborted {
		row.Outcome = CallOutcomeBlocked
		row.Reason = sanitizeAuditReason(firstNonEmpty(out.BlockReason, out.Output, "Blocked by tool policy."))
		finalizeAPICallRecord(&row)
		return row
	}
	if out.IsError {
		row.Outcome = CallOutcomeError
		row.Reason = sanitizeAuditReason(strings.TrimSpace(out.Output))
		if row.Reason == "" {
			row.Reason = "tool call failed"
		}
		finalizeAPICallRecord(&row)
		return row
	}
	row.Outcome = CallOutcomeOK
	row.ResultSummary = sanitizeAuditSummary(summarizeToolOutput(out.Output, out.IsJSON))
	finalizeAPICallRecord(&row)
	return row
}

func (rec *callRecorder) snapshot() APICallLog {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	total := len(rec.records)
	if total == 0 {
		return APICallLog{Total: 0, Entries: nil}
	}
	head, tail := rec.limits.head, rec.limits.tail
	keep := head + tail
	if total <= keep {
		out := make([]APICallRecord, total)
		copy(out, rec.records)
		return APICallLog{Total: total, Entries: out}
	}
	dropped := total - keep
	out := make([]APICallRecord, 0, keep)
	out = append(out, rec.records[:head]...)
	out = append(out, rec.records[total-tail:]...)
	return APICallLog{Total: total, Dropped: dropped, Entries: out}
}

func (log APICallLog) compactSummary() string {
	if log.Total == 0 {
		return ""
	}
	var b strings.Builder
	if log.Dropped > 0 {
		fmt.Fprintf(&b, "api calls: %d total (%d in log, %d omitted)\n", log.Total, len(log.Entries), log.Dropped)
	} else {
		fmt.Fprintf(&b, "api calls: %d\n", log.Total)
	}
	for _, e := range log.Entries {
		line := fmt.Sprintf("#%d %s %dms %s", e.Seq, e.Method, e.DurationMs, e.Outcome)
		if e.Reason != "" {
			line += " — " + clipUTF8(e.Reason, 80)
		} else if e.ResultSummary != "" {
			line += " → " + e.ResultSummary
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return strings.TrimRight(b.String(), "\n")
}

func bindingMethodName(entry bindingEntry) string {
	if entry.methodName != "" {
		return entry.methodName
	}
	if entry.pluginID != "" {
		return "plugins." + entry.pluginID + "." + entry.toolName
	}
	if spec, ok := builtinSpecs[entry.rawName]; ok {
		return fmt.Sprintf("octo.%s.%s", spec.namespace, spec.method)
	}
	return "octo.tools." + toCamelIdent(entry.rawName)
}

func scrubAuditText(s string) string {
	if s == "" {
		return s
	}
	return diag.Scrub(s)
}

func sanitizeAuditReason(s string) string {
	return clipUTF8(scrubAuditText(strings.TrimSpace(s)), 512)
}

func sanitizeAuditSummary(s string) string {
	return clipUTF8(scrubAuditText(s), 256)
}

func finalizeAPICallRecord(row *APICallRecord) {
	row.ArgsPreview = clipUTF8(scrubAuditText(row.ArgsPreview), defaultAuditArgsPreviewByte+64)
	row.Reason = scrubAuditText(row.Reason)
	row.ResultSummary = scrubAuditText(row.ResultSummary)
}

func redactArgsPreview(raw json.RawMessage, maxBytes int) string {
	if len(raw) == 0 {
		return "{}"
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		s := scrubAuditText(string(raw))
		return clipUTF8(s, maxBytes)
	}
	redactArgsMap(m)
	b, err := json.Marshal(m)
	if err != nil {
		return "{}"
	}
	s := scrubAuditText(string(b))
	if len(s) > maxBytes {
		return clipUTF8(s, maxBytes) + "…"
	}
	return s
}

func redactArgsMap(m map[string]any) {
	if len(m) == 0 {
		return
	}
	if name, _ := m["name"].(string); m["value"] != nil && isSensitiveHeaderName(name) {
		m["value"] = redactSensitiveValue(m["value"])
	}
	for k, v := range m {
		if isSensitiveArgKey(k) {
			m[k] = redactSensitiveValue(v)
			continue
		}
		m[k] = redactArgsValue(v)
	}
}

func redactArgsValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		redactArgsMap(x)
		return x
	case []any:
		for i, item := range x {
			x[i] = redactArgsValue(item)
		}
		return x
	case string:
		if redacted, ok := redactEnvAssignment(x); ok {
			return redacted
		}
		return scrubAuditText(x)
	default:
		return v
	}
}

func isSensitiveArgKey(k string) bool {
	kl := strings.ToLower(strings.TrimSpace(k))
	switch kl {
	case "author", "authors":
		return false
	}
	for _, frag := range []string{
		"content", "token", "secret", "password", "api_key", "apikey",
		"authorization", "env", "cookie", "credential", "private_key", "session",
	} {
		if strings.Contains(kl, frag) {
			return true
		}
	}
	if strings.Contains(kl, "author") {
		return false
	}
	if kl == "auth" || kl == "authentication" || strings.Contains(kl, "authorization") {
		return true
	}
	if strings.Contains(kl, "auth") {
		return true
	}
	return false
}

func isSensitiveHeaderName(name string) bool {
	nl := strings.ToLower(strings.TrimSpace(name))
	switch nl {
	case "authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "api-key":
		return true
	}
	return strings.Contains(nl, "token") || strings.Contains(nl, "secret") || nl == "auth"
}

func redactEnvAssignment(s string) (string, bool) {
	eq := strings.IndexByte(s, '=')
	if eq <= 0 {
		return "", false
	}
	key := strings.ToLower(strings.TrimSpace(s[:eq]))
	val := s[eq+1:]
	if !isSensitiveArgKey(key) && !strings.Contains(key, "secret") && !strings.Contains(key, "token") && !strings.Contains(key, "password") {
		return "", false
	}
	return key + "=[redacted:" + fmt.Sprint(len(val)) + "b]", true
}

func redactSensitiveValue(v any) any {
	switch x := v.(type) {
	case string:
		return "[redacted:" + fmt.Sprint(len(x)) + "b]"
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = redactSensitiveValue(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, item := range x {
			out[k] = redactSensitiveValue(item)
		}
		return out
	default:
		return "[redacted]"
	}
}

func summarizeToolOutput(output string, isJSON bool) string {
	trim := strings.TrimSpace(output)
	if trim == "" {
		return "empty"
	}
	if !isJSON && !json.Valid([]byte(trim)) {
		n := len(trim)
		lines := 1 + strings.Count(trim, "\n")
		if lines > 1 {
			return fmt.Sprintf("%d lines, %d bytes", lines, n)
		}
		return fmt.Sprintf("%d bytes", n)
	}
	var v any
	if json.Unmarshal([]byte(trim), &v) != nil {
		return fmt.Sprintf("%d bytes", len(trim))
	}
	return summarizeJSONValue(v)
}

func summarizeJSONValue(v any) string {
	switch x := v.(type) {
	case string:
		if strings.Contains(x, "[REDACTED]") {
			return "string [redacted]"
		}
		return fmt.Sprintf("string %d bytes", len(x))
	case []any:
		return fmt.Sprintf("%d items", len(x))
	case map[string]any:
		return fmt.Sprintf("%d keys", len(x))
	case float64:
		return fmt.Sprintf("number %v", x)
	case bool:
		return fmt.Sprintf("bool %v", x)
	case nil:
		return "null"
	default:
		return "json value"
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// RunCodeToolResult is the JSON tool result for run_code (backward-compatible text field).
type RunCodeToolResult struct {
	Text       string     `json:"text"`
	APICallLog APICallLog `json:"apiCallLog"`
}

// FormatRunCodeToolResult builds the JSON string returned by the run_code tool.
// MCP and the built-in agent loop store this string as the tool result text block;
// ACP/MCP callers that need legacy plain output should use RunCodeResultText.
func FormatRunCodeToolResult(res ExecResult, maxBytes int) string {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxOutputBytes
	}
	text := legacyTextResult(res, maxBytes)
	log := res.APICallLog
	if summary := log.compactSummary(); summary != "" {
		if text == "(no output)" {
			text = summary
		} else {
			text = text + "\n\n" + summary
		}
	}
	payload := RunCodeToolResult{
		Text:       toolsTruncate(scrubAuditText(text), maxBytes, runCodeTruncHint),
		APICallLog: log,
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return toolsTruncate(text, maxBytes, runCodeTruncHint)
	}
	out := string(b)
	if len(out) > maxBytes+4096 {
		// Keep JSON parseable: shrink text field further.
		payload.Text = toolsTruncate(payload.Text, maxBytes/2, runCodeTruncHint)
		b, _ = json.Marshal(payload)
		out = string(b)
	}
	return out
}

func legacyTextResult(res ExecResult, maxBytes int) string {
	var parts []string
	if len(res.Logs) > 0 {
		parts = append(parts, strings.Join(res.Logs, "\n"))
	}
	if res.Value != "" {
		parts = append(parts, res.Value)
	}
	out := strings.Join(parts, "\n")
	if out == "" {
		out = "(no output)"
	}
	if res.Truncated && len(out) <= maxBytes {
		out += "\n[logs truncated: exceeded output cap]"
	}
	return out
}

// ParseRunCodeToolResult extracts structured fields; plain legacy strings return ok=false.
// RunCodeResultText returns the human-visible text portion of a run_code tool result.
func RunCodeResultText(s string) string {
	if p, ok := ParseRunCodeToolResult(s); ok {
		return p.Text
	}
	return s
}

func ParseRunCodeToolResult(s string) (RunCodeToolResult, bool) {
	trim := strings.TrimSpace(s)
	if trim == "" || trim[0] != '{' {
		return RunCodeToolResult{}, false
	}
	var r RunCodeToolResult
	if json.Unmarshal([]byte(trim), &r) != nil {
		return RunCodeToolResult{}, false
	}
	if r.Text == "" && r.APICallLog.Total == 0 {
		return RunCodeToolResult{}, false
	}
	return r, true
}

func toolsTruncate(s string, max int, hint string) string {
	return tools.Truncate(s, max, hint)
}

func inferBlockedFromOutput(isErr bool, output string) (blocked bool, reason string) {
	if !isErr {
		return false, ""
	}
	msg := strings.TrimSpace(output)
	lower := strings.ToLower(msg)
	if strings.HasPrefix(lower, "blocked by") {
		return true, msg
	}
	return false, ""
}
