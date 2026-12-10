package codemode

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestGenerateDTS_BuiltinsAndPlugins(t *testing.T) {
	builtins := []ToolDescriptor{
		{
			Name:        "read_file",
			Description: "Read a text file under a project folder.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["path"]}`),
		},
		{
			Name:        "write_file",
			Description: "Write a text file.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"},"folder":{"type":"string"}},"required":["path","content"]}`),
		},
		{
			Name:        "bash",
			Description: "Run a shell command.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"command":{"type":"string"},"folder":{"type":"string"}},"required":["command"]}`),
		},
		{
			Name:        "run_code",
			Description: "Must never be emitted recursively inside .d.ts",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"code":{"type":"string"}},"required":["code"]}`),
		},
		{
			Name:        "custom_ping",
			Description: "Custom remote tool",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"target":{"type":"string"},"count":{"type":"integer"}},"required":["target"]}`),
		},
	}

	plugins := []PluginTool{
		{
			PluginID:    "turn-meter",
			ToolName:    "stats",
			Description: "Return turn and tool stats.",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"includeRecent":{"type":"boolean"}}}`),
			OutputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"turnsCompleted": {"type": "integer"},
					"toolCalls": {"type": "integer"},
					"byTool": {"type": "object", "additionalProperties": {"type": "integer"}}
				},
				"required": ["turnsCompleted", "toolCalls"]
			}`),
		},
		{
			PluginID:     "turn-meter",
			ToolName:     "reset",
			Description:  "Reset counters.",
			InputSchema:  json.RawMessage(`{"type":"object","properties":{}}`),
			OutputSchema: json.RawMessage(`{"type":"object","properties":{"reset":{"type":"boolean"}},"required":["reset"]}`),
		},
	}

	dts := GenerateDTS(builtins, plugins)

	wantSubstrings := []string{
		"declare const console:",
		"declare const octo:",
		"readonly fs:",
		"read(path: string, opts?: { limit?: number; offset?: number }): Promise<string>;",
		"write(path: string, content: string, opts?: { folder?: string }): Promise<string>;",
		"readonly shell:",
		"run(command: string, opts?: { folder?: string }): Promise<string>;",
		"readonly tools:",
		"customPing(input: { count?: number; target: string }): Promise<unknown>;",
		"declare const plugins:",
		"readonly turnMeter:",
		"stats(input?: { includeRecent?: boolean }): Promise<{ byTool?: Record<string, number>; toolCalls: number; turnsCompleted: number }>;",
		"reset(): Promise<{ reset: boolean }>;",
	}
	for _, want := range wantSubstrings {
		if !strings.Contains(dts, want) {
			t.Errorf("expected .d.ts to contain %q\ngot:\n%s", want, dts)
		}
	}
	if strings.Contains(dts, "runCode") || strings.Contains(dts, "run_code") {
		t.Errorf("run_code must not appear in generated .d.ts:\n%s", dts)
	}
	if strings.Contains(dts, "readonly web:") {
		t.Errorf("disabled web_fetch must not appear in generated .d.ts:\n%s", dts)
	}
}

func TestPluginCamelIDAndCollisions(t *testing.T) {
	cases := map[string]string{
		"turn-meter":        "turnMeter",
		"octo.turn-auditor": "octoTurnAuditor",
		"my_plugin_v2":      "myPluginV2",
		"123-tool":          "_123Tool",
		"default":           "_default",
	}
	for in, want := range cases {
		if got := PluginCamelID(in); got != want {
			t.Errorf("PluginCamelID(%q) = %q, want %q", in, got, want)
		}
	}

	// Colliding plugin IDs disambiguate deterministically in sorted ID order.
	resolved := ResolvePluginNamespaces([]PluginTool{
		{PluginID: "acme.foo", ToolName: "run"},
		{PluginID: "acme-foo", ToolName: "run"},
	})
	if len(resolved) != 2 {
		t.Fatalf("expected 2 namespaces, got %d", len(resolved))
	}
	if resolved[0].PluginID != "acme-foo" || resolved[0].Namespace != "acmeFoo" {
		t.Errorf("first namespace = %+v, want acme-foo -> acmeFoo", resolved[0])
	}
	if resolved[1].PluginID != "acme.foo" || resolved[1].Namespace != "acmeFoo_2" {
		t.Errorf("second namespace = %+v, want acme.foo -> acmeFoo_2", resolved[1])
	}
}

func TestSchemaToTS_ComplexTypes(t *testing.T) {
	pt := PluginTool{
		PluginID: "schema-test",
		ToolName: "query",
		InputSchema: json.RawMessage(`{
			"type": "object",
			"$defs": {
				"Filter": {
					"type": "object",
					"properties": {
						"mode": {"type": "string", "enum": ["fast", "deep"]},
						"tags": {"type": "array", "items": {"type": "string"}},
						"nullable": {"type": ["string", "null"]}
					},
					"required": ["mode"]
				}
			},
			"properties": {
				"filter": {"$ref": "#/$defs/Filter"},
				"choice": {"oneOf": [{"type": "string"}, {"type": "integer"}]},
				"kebab-key": {"const": "v1"}
			},
			"required": ["filter"]
		}`),
	}
	dts := GenerateDTS(nil, []PluginTool{pt})
	want := `query(input: { choice?: string | number; filter: { mode: "fast" | "deep"; nullable?: string | null; tags?: string[] }; "kebab-key"?: "v1" }): Promise<unknown>;`
	if !strings.Contains(dts, want) {
		t.Errorf("expected complex TS signature %q\ngot:\n%s", want, dts)
	}
}
