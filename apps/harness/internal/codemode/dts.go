package codemode

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode"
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

// resolvedPluginNamespace maps one plugin's camelCase JS namespace to its tools.
type resolvedPluginNamespace struct {
	PluginID  string
	Namespace string
	Tools     []PluginTool
}

// ResolvePluginNamespaces assigns deterministic, collision-free camelCase
// namespaces under `plugins.<namespace>.<toolName>`.
func ResolvePluginNamespaces(list []PluginTool) []resolvedPluginNamespace {
	if len(list) == 0 {
		return nil
	}
	byID := make(map[string][]PluginTool)
	for _, pt := range list {
		if pt.PluginID == "" || pt.ToolName == "" {
			continue
		}
		byID[pt.PluginID] = append(byID[pt.PluginID], pt)
	}
	ids := slices.Sorted(maps.Keys(byID))
	used := make(map[string]int, len(ids))
	out := make([]resolvedPluginNamespace, 0, len(ids))
	for _, id := range ids {
		base := PluginCamelID(id)
		ns := base
		if n := used[base]; n > 0 {
			for k := n + 1; ; k++ {
				cand := fmt.Sprintf("%s_%d", base, k)
				if used[cand] == 0 {
					ns = cand
					used[base] = k
					break
				}
			}
		} else {
			used[base] = 1
		}
		used[ns] = 1
		ts := slices.Clone(byID[id])
		slices.SortFunc(ts, func(a, b PluginTool) int { return strings.Compare(a.ToolName, b.ToolName) })
		out = append(out, resolvedPluginNamespace{PluginID: id, Namespace: ns, Tools: ts})
	}
	return out
}

// PluginCamelID converts a plugin ID (e.g. "turn-meter", "octo.turn-auditor")
// into a valid lowerCamelCase JS identifier ("turnMeter", "octoTurnAuditor").
func PluginCamelID(id string) string {
	return toCamelIdent(id)
}

func toCamelIdent(raw string) string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == '.' || r == '-' || r == '_' || r == ':' || r == '/' || unicode.IsSpace(r)
	})
	var b strings.Builder
	for i, p := range parts {
		clean := sanitizeIdentChars(p)
		if clean == "" {
			continue
		}
		if b.Len() == 0 {
			b.WriteString(strings.ToLower(clean[:1]) + clean[1:])
			continue
		}
		if i > 0 {
			b.WriteString(strings.ToUpper(clean[:1]) + clean[1:])
		}
	}
	out := b.String()
	if out == "" {
		return "plugin"
	}
	if out[0] >= '0' && out[0] <= '9' {
		out = "_" + out
	}
	if isJSReserved(out) {
		out = "_" + out
	}
	return out
}

func sanitizeIdentChars(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

var jsReserved = map[string]bool{
	"break": true, "case": true, "catch": true, "class": true, "const": true,
	"continue": true, "debugger": true, "default": true, "delete": true, "do": true,
	"else": true, "enum": true, "export": true, "extends": true, "false": true,
	"finally": true, "for": true, "function": true, "if": true, "import": true,
	"in": true, "instanceof": true, "let": true, "new": true, "null": true,
	"return": true, "super": true, "switch": true, "this": true, "throw": true,
	"true": true, "try": true, "typeof": true, "var": true, "void": true,
	"while": true, "with": true, "yield": true, "await": true, "constructor": true,
	"__proto__": true, "prototype": true,
}

func isJSReserved(s string) bool { return jsReserved[s] }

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
