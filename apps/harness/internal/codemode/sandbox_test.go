package codemode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func sampleBuiltins() []ToolDescriptor {
	return []ToolDescriptor{
		{Name: "list_dir", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}}}`)},
		{Name: "read_file", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["path"]}`)},
		{Name: "write_file", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}`)},
		{Name: "bash", InputSchema: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}`)},
	}
}

func samplePlugins() []PluginTool {
	return []PluginTool{
		{
			PluginID:     "turn-meter",
			ToolName:     "stats",
			InputSchema:  json.RawMessage(`{"type":"object","properties":{"includeRecent":{"type":"boolean"}}}`),
			OutputSchema: json.RawMessage(`{"type":"object","properties":{"calls":{"type":"integer"}}}`),
		},
	}
}

func TestSandbox_ThreeToolsInLoopWithTypeScript(t *testing.T) {
	t.Parallel()
	files := map[string]string{
		"a.txt": "alpha=10",
		"b.txt": "beta=20",
	}
	var seen []ToolInvocation
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		seen = append(seen, call)
		switch call.RawName {
		case "list_dir":
			return ToolOutcome{Output: "a.txt\nb.txt"}, nil
		case "read_file":
			var in struct{ Path string }
			_ = json.Unmarshal(call.Input, &in)
			if content, ok := files[in.Path]; ok {
				return ToolOutcome{Output: content}, nil
			}
			return ToolOutcome{Output: "file not found", IsError: true}, nil
		case "plugin:turn-meter:stats":
			return ToolOutcome{Output: fmt.Sprintf(`{"calls":%d,"source":"turn-meter"}`, len(seen)), IsJSON: true}, nil
		default:
			return ToolOutcome{Output: "unexpected tool " + call.RawName, IsError: true}, nil
		}
	})

	snippet := `
interface FileEntry {
  name: string;
  value: number;
}
const listing: string = await octo.fs.list(".");
const names: string[] = listing.split("\n").filter(Boolean);
const entries: FileEntry[] = [];
for (const name of names) {
  const body = await octo.fs.read(name);
  const parts = body.split("=");
  entries.push({ name, value: Number(parts[1] ?? 0) });
}
const meter = await plugins.turnMeter.stats({ includeRecent: false }) as { calls: number; source: string };
console.log("processed", entries.length, "files");
return {
  total: entries.reduce((acc, item) => acc + item.value, 0),
  files: entries.map((e) => e.name),
  meterCalls: meter.calls,
  source: meter.source,
};
`
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     snippet,
		Builtins: sampleBuiltins(),
		Plugins:  samplePlugins(),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if res.Calls != 4 {
		t.Fatalf("expected 4 tool calls (list + 2 reads + stats), got %d", res.Calls)
	}
	if len(res.Logs) != 1 || res.Logs[0] != "processed 2 files" {
		t.Fatalf("unexpected logs: %#v", res.Logs)
	}
	var got struct {
		Total      int      `json:"total"`
		Files      []string `json:"files"`
		MeterCalls int      `json:"meterCalls"`
		Source     string   `json:"source"`
	}
	if err := json.Unmarshal([]byte(res.Value), &got); err != nil {
		t.Fatalf("unmarshal return value %q: %v", res.Value, err)
	}
	if got.Total != 30 || len(got.Files) != 2 || got.MeterCalls != 4 || got.Source != "turn-meter" {
		t.Fatalf("unexpected return payload: %+v", got)
	}
	if seen[0].ToolKind != ToolKindRead || seen[1].Path != "a.txt" || seen[3].PluginID != "turn-meter" || seen[3].ToolName != "stats" {
		t.Fatalf("unexpected normalized invocations: %+v", seen)
	}
}

func TestSandbox_GuardBlocksAndRedactsInsideSnippet(t *testing.T) {
	t.Parallel()
	var writeExecuted bool
	invoker := ToolInvokerFunc(func(_ context.Context, call ToolInvocation) (ToolOutcome, error) {
		if call.ToolKind == ToolKindWrite && strings.HasSuffix(call.Path, ".env") {
			return ToolOutcome{Output: "Blocked by guard: writing .env is forbidden", IsError: true}, nil
		}
		if call.RawName == "write_file" {
			writeExecuted = true
			return ToolOutcome{Output: "ok"}, nil
		}
		if call.RawName == "read_file" {
			// Simulate afterToolCall secret redaction.
			return ToolOutcome{Output: "API_KEY=[REDACTED]"}, nil
		}
		return ToolOutcome{Output: "ok"}, nil
	})

	// Uncaught guard block fails snippet with guard reason.
	_, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code:     `await octo.fs.write(".env", "SECRET=123"); return "unreachable";`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
	})
	if err == nil || !errors.Is(err, ErrRuntime) || !strings.Contains(err.Error(), "writing .env is forbidden") {
		t.Fatalf("expected guard block error, got %v", err)
	}
	if writeExecuted {
		t.Fatal("blocked write must never reach underlying handler")
	}

	// Caught guard block + redacted read verifies script sees redacted data and guard still holds.
	res, err := NewQuickJSEngine().Run(context.Background(), ExecRequest{
		Code: `
let blocked = "";
try {
  await octo.fs.write(".env", "SECRET=123");
} catch (e) {
  blocked = (e as Error).message;
}
const read = await octo.fs.read("config.txt");
return { blocked, read };
`,
		Builtins: sampleBuiltins(),
		Invoker:  invoker,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if writeExecuted {
		t.Fatal("blocked write must never execute even when caught in JS")
	}
	if !strings.Contains(res.Value, "writing .env is forbidden") || !strings.Contains(res.Value, "[REDACTED]") {
		t.Fatalf("expected guard error and redacted content in return value, got %s", res.Value)
	}
}
