package codemode

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCallRecorder_OrderingCapsAndRedaction(t *testing.T) {
	t.Parallel()
	rec := newCallRecorder(Limits{AuditLogHead: 2, AuditLogTail: 1, AuditArgsPreviewBytes: 80})
	raw := json.RawMessage(`{"path":"a.txt","content":"SECRET_LONG_VALUE_0123456789","token":"abc"}`)
	seq := rec.begin("octo.fs.write", raw)
	time.Sleep(2 * time.Millisecond)
	rec.finish(seq, ToolOutcome{Output: "ok", DurationMs: 3}, nil)

	seq2 := rec.begin("octo.fs.read", json.RawMessage(`{"path":"b.txt"}`))
	rec.finish(seq2, ToolOutcome{Output: "hello", DurationMs: 1}, nil)

	seq3 := rec.begin("octo.fs.read", json.RawMessage(`{"path":"c.txt"}`))
	rec.finish(seq3, ToolOutcome{IsError: true, Output: "file missing"}, nil)

	for i := 4; i <= 6; i++ {
		s := rec.begin("octo.fs.read", json.RawMessage(`{"path":"x"}`))
		rec.finish(s, ToolOutcome{Output: "x"}, nil)
	}

	log := rec.snapshot()
	if log.Total != 6 || log.Dropped != 3 || len(log.Entries) != 3 {
		t.Fatalf("cap: total=%d dropped=%d entries=%d", log.Total, log.Dropped, len(log.Entries))
	}
	if log.Entries[0].Seq != 1 || log.Entries[1].Seq != 2 || log.Entries[2].Seq != 6 {
		t.Fatalf("head/tail seqs: %+v", log.Entries)
	}
	if !strings.Contains(log.Entries[0].ArgsPreview, "redacted") {
		t.Fatalf("expected redacted args, got %q", log.Entries[0].ArgsPreview)
	}
	if log.Entries[0].Outcome != CallOutcomeOK || log.Entries[1].Outcome != CallOutcomeOK {
		t.Fatalf("head outcomes: %+v", log.Entries[:2])
	}
	full := newCallRecorder(Limits{AuditLogHead: 100, AuditLogTail: 100})
	for i := 0; i < 6; i++ {
		s := full.begin("octo.fs.read", json.RawMessage(`{"path":"x"}`))
		out := ToolOutcome{Output: "x"}
		if i == 2 {
			out = ToolOutcome{IsError: true, Output: "file missing"}
		}
		full.finish(s, out, nil)
	}
	if full.snapshot().Entries[2].Outcome != CallOutcomeError {
		t.Fatalf("expected error on seq 3, got %+v", full.snapshot().Entries[2])
	}
}

func TestCallRecorder_BlockedAndInFlight(t *testing.T) {
	t.Parallel()
	rec := newCallRecorder(Limits{})
	seq := rec.begin("octo.fs.write", json.RawMessage(`{"path":".env"}`))
	rec.finish(seq, ToolOutcome{
		IsError:     true,
		Blocked:     true,
		BlockReason: "Blocked by guard: writing .env is forbidden",
	}, nil)
	rec.begin("octo.fs.read", json.RawMessage(`{"path":"slow"}`))
	rec.flushInFlight(CallOutcomeInFlight, "timed out")
	log := rec.snapshot()
	if len(log.Entries) != 2 {
		t.Fatalf("entries=%d", len(log.Entries))
	}
	if log.Entries[0].Outcome != CallOutcomeBlocked || log.Entries[1].Outcome != CallOutcomeInFlight {
		t.Fatalf("got %+v", log.Entries)
	}
}

func TestSummarizeToolOutput(t *testing.T) {
	t.Parallel()
	if s := summarizeToolOutput(`{"calls":3,"items":[1,2]}`, true); !strings.Contains(s, "keys") {
		t.Fatalf("json object: %s", s)
	}
	if s := summarizeToolOutput("a\nb\nc", false); s != "3 lines, 5 bytes" {
		t.Fatalf("lines: %s", s)
	}
}

func TestParseRunCodeToolResult_BackCompat(t *testing.T) {
	t.Parallel()
	if _, ok := ParseRunCodeToolResult("plain output\n"); ok {
		t.Fatal("plain text must not parse")
	}
	raw := `{"text":"hi","apiCallLog":{"total":1,"entries":[{"seq":1,"method":"octo.fs.read","outcome":"ok","startedAt":"2020-01-01T00:00:00Z"}]}}`
	parsed, ok := ParseRunCodeToolResult(raw)
	if !ok || parsed.Text != "hi" || parsed.APICallLog.Total != 1 {
		t.Fatalf("parse failed: %+v ok=%v", parsed, ok)
	}
}

func TestBindingPlan_EveryEntryWrappedInBootstrap(t *testing.T) {
	t.Parallel()
	builtins := sampleBuiltins()
	plugins := samplePlugins()
	plan := buildBindingPlan(builtins, plugins)
	for id := range plan.entries {
		if !strings.Contains(plan.bootstrap, id) {
			t.Fatalf("binding %q not referenced in bootstrap", id)
		}
		wrapped := strings.Contains(plan.bootstrap, "makeObj("+strconv.Quote(id)) ||
			strings.Contains(plan.bootstrap, "makePos1("+strconv.Quote(id)) ||
			strings.Contains(plan.bootstrap, "makePos2("+strconv.Quote(id))
		if !wrapped {
			t.Fatalf("binding %q has map entry but no makeObj/makePos wrapper in bootstrap", id)
		}
	}
}
