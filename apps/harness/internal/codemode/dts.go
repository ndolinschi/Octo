package codemode

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

type argMode uint8

const (
	argObject      argMode = iota // fn(input: { ... })
	argPos1Opt                    // fn(p1: string, opts?: { ... })
	argPos1OptZero                // fn(p1?: string, opts?: { ... })
	argPos2Opt                    // fn(p1: string, p2: string, opts?: { ... })
)

type builtinSpec struct {
	namespace  string
	method     string
	mode       argMode
	pos1       string
	pos2       string
	kind       ToolKind
	pathArg    string
	commandArg string
	jsonResult bool
}

var builtinSpecs = map[string]builtinSpec{
	"read_file":      {namespace: "fs", method: "read", mode: argPos1Opt, pos1: "path", kind: ToolKindRead, pathArg: "path"},
	"write_file":     {namespace: "fs", method: "write", mode: argPos2Opt, pos1: "path", pos2: "content", kind: ToolKindWrite, pathArg: "path"},
	"edit":           {namespace: "fs", method: "edit", mode: argObject, kind: ToolKindEdit, pathArg: "path"},
	"list_dir":       {namespace: "fs", method: "list", mode: argPos1OptZero, pos1: "path", kind: ToolKindRead, pathArg: "path"},
	"glob":           {namespace: "fs", method: "glob", mode: argPos1Opt, pos1: "pattern", kind: ToolKindSearch, pathArg: "path"},
	"search_files":   {namespace: "fs", method: "search", mode: argPos1Opt, pos1: "pattern", kind: ToolKindSearch, pathArg: "path"},
	"bash":           {namespace: "shell", method: "run", mode: argPos1Opt, pos1: "command", kind: ToolKindExec, commandArg: "command"},
	"web_fetch":      {namespace: "web", method: "fetch", mode: argPos1Opt, pos1: "url", kind: ToolKindFetch},
	"read_note":      {namespace: "notes", method: "read", mode: argPos1Opt, pos1: "id", kind: ToolKindOther},
	"search_notes":   {namespace: "notes", method: "search", mode: argPos1Opt, pos1: "query", kind: ToolKindOther, jsonResult: true},
	"write_note":     {namespace: "notes", method: "write", mode: argObject, kind: ToolKindOther},
	"save_note":      {namespace: "notes", method: "save", mode: argPos2Opt, pos1: "title", pos2: "content", kind: ToolKindOther},
	"delete_note":    {namespace: "notes", method: "delete", mode: argPos1Opt, pos1: "title", kind: ToolKindOther},
	"memory":         {namespace: "memory", method: "command", mode: argObject, kind: ToolKindOther},
	"memory_search":  {namespace: "memory", method: "search", mode: argObject, kind: ToolKindOther, jsonResult: true},
	"recall_message": {namespace: "memory", method: "recall", mode: argObject, kind: ToolKindOther, jsonResult: true},
	"task_update":    {namespace: "memory", method: "updateTask", mode: argObject, kind: ToolKindOther, jsonResult: true},
	"remember":       {namespace: "memory", method: "remember", mode: argObject, kind: ToolKindOther, jsonResult: true},
	"spawn_agent":    {namespace: "agents", method: "spawn", mode: argObject, kind: ToolKindOther},
	"request_input":  {namespace: "input", method: "request", mode: argObject, kind: ToolKindOther, jsonResult: true},
}

// ToolKindFor returns the locked normalized ToolKind for a raw tool name.
func ToolKindFor(rawName string) ToolKind {
	if s, ok := builtinSpecs[rawName]; ok {
		return s.kind
	}
	switch rawName {
	case "list_files", "fs/read_text_file":
		return ToolKindRead
	case "fs/write_text_file":
		return ToolKindWrite
	case "edit_file", "patch":
		return ToolKindEdit
	case "run_command":
		return ToolKindExec
	case "search", "grep":
		return ToolKindSearch
	default:
		return ToolKindOther
	}
}

// ExtractPathCommand pulls path and command metadata from JSON tool arguments.
func ExtractPathCommand(rawName string, input json.RawMessage) (path, command string) {
	if len(input) == 0 {
		return "", ""
	}
	var m map[string]any
	if json.Unmarshal(input, &m) != nil {
		return "", ""
	}
	if s, ok := builtinSpecs[rawName]; ok {
		if s.pathArg != "" {
			if v, ok := m[s.pathArg].(string); ok {
				path = v
			}
		}
		if s.commandArg != "" {
			if v, ok := m[s.commandArg].(string); ok {
				command = v
			}
		}
		return path, command
	}
	if v, ok := m["path"].(string); ok {
		path = v
	}
	if v, ok := m["command"].(string); ok {
		command = v
	}
	return path, command
}

// GenerateDTS renders the TypeScript declaration file describing all enabled
// built-in (`octo.*`) and plugin (`plugins.<camelId>.*`) bindings.
func GenerateDTS(builtins []ToolDescriptor, plugins []PluginTool) string {
	var b strings.Builder
	b.WriteString("// Generated Octo Code Mode API\n")
	b.WriteString("declare const console: {\n")
	b.WriteString("  log(...args: unknown[]): void;\n")
	b.WriteString("  warn(...args: unknown[]): void;\n")
	b.WriteString("  error(...args: unknown[]): void;\n")
	b.WriteString("};\n\n")

	writeOctoDTS(&b, builtins)
	writePluginsDTS(&b, plugins)
	return strings.TrimRight(b.String(), "\n") + "\n"
}

func writeOctoDTS(b *strings.Builder, builtins []ToolDescriptor) {
	byNS := make(map[string][]ToolDescriptor)
	for _, d := range builtins {
		if d.Name == "" || d.Name == ToolRunCode {
			continue
		}
		ns := "tools"
		if spec, ok := builtinSpecs[d.Name]; ok {
			ns = spec.namespace
		}
		byNS[ns] = append(byNS[ns], d)
	}
	b.WriteString("declare const octo: {\n")
	nsOrder := []string{"fs", "shell", "web", "notes", "memory", "agents", "input", "tools"}
	for _, ns := range nsOrder {
		defs := byNS[ns]
		if len(defs) == 0 {
			continue
		}
		slices.SortFunc(defs, func(a, b ToolDescriptor) int {
			return strings.Compare(builtinMethodName(a.Name), builtinMethodName(b.Name))
		})
		fmt.Fprintf(b, "  readonly %s: {\n", ns)
		for _, d := range defs {
			writeDocComment(b, "    ", d.Description)
			fmt.Fprintf(b, "    %s;\n", builtinSignature(d))
		}
		b.WriteString("  };\n")
	}
	b.WriteString("};\n")
}

func writePluginsDTS(b *strings.Builder, plugins []PluginTool) {
	resolved := ResolvePluginNamespaces(plugins)
	b.WriteString("\ndeclare const plugins: {\n")
	for _, rp := range resolved {
		fmt.Fprintf(b, "  readonly %s: {\n", rp.Namespace)
		for _, pt := range rp.Tools {
			writeDocComment(b, "    ", pt.Description)
			sig := pluginSignature(pt)
			fmt.Fprintf(b, "    %s;\n", sig)
		}
		b.WriteString("  };\n")
	}
	b.WriteString("};\n")
}

func builtinMethodName(rawName string) string {
	if s, ok := builtinSpecs[rawName]; ok {
		return s.method
	}
	return toCamelIdent(rawName)
}
