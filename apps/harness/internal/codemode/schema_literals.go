package codemode

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

func parseSchemaTypes(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var single string
	if json.Unmarshal(raw, &single) == nil && single != "" {
		return []string{single}
	}
	var multi []string
	if json.Unmarshal(raw, &multi) == nil {
		return multi
	}
	return nil
}

func resolveRef(ref string, root jsonSchema) (jsonSchema, bool) {
	if name, ok := strings.CutPrefix(ref, "#/$defs/"); ok {
		sc, found := root.Defs[name]
		return sc, found
	}
	if name, ok := strings.CutPrefix(ref, "#/definitions/"); ok {
		sc, found := root.Definitions[name]
		return sc, found
	}
	return jsonSchema{}, false
}

func renderLiteral(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "unknown"
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strconv.Quote(s)
	}
	if trimmed == "true" || trimmed == "false" || trimmed == "null" {
		return trimmed
	}
	var f float64
	if json.Unmarshal(raw, &f) == nil {
		return trimmed
	}
	return "unknown"
}

func formatPropKey(k string) string {
	if isValidSimpleIdent(k) {
		return k
	}
	return strconv.Quote(k)
}

func isValidSimpleIdent(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_' || (i > 0 && r >= '0' && r <= '9')
		if !ok {
			return false
		}
	}
	return true
}

func writeDocComment(b *strings.Builder, indent, desc string) {
	desc = strings.TrimSpace(desc)
	if desc == "" {
		return
	}
	desc = strings.ReplaceAll(desc, "*/", "* /")
	desc = strings.Join(strings.Fields(desc), " ")
	if len(desc) > 220 {
		desc = desc[:217] + "..."
	}
	fmt.Fprintf(b, "%s/** %s */\n", indent, desc)
}
