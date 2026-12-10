package codemode

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode"
)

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
