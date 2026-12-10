package codemode

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
)

const maxSchemaDepth = 12

type jsonSchema struct {
	Type                 json.RawMessage       `json:"type"`
	Description          string                `json:"description"`
	Enum                 []json.RawMessage     `json:"enum"`
	Const                json.RawMessage       `json:"const"`
	Properties           map[string]jsonSchema `json:"properties"`
	Required             []string              `json:"required"`
	Items                *jsonSchema           `json:"items"`
	AdditionalProperties json.RawMessage       `json:"additionalProperties"`
	AnyOf                []jsonSchema          `json:"anyOf"`
	OneOf                []jsonSchema          `json:"oneOf"`
	Ref                  string                `json:"$ref"`
	Defs                 map[string]jsonSchema `json:"$defs"`
	Definitions          map[string]jsonSchema `json:"definitions"`
}

func builtinSignature(d ToolDescriptor) string {
	spec, known := builtinSpecs[d.Name]
	method := builtinMethodName(d.Name)
	ret := "string"
	if !known || spec.jsonResult {
		ret = "unknown"
	}
	sc, ok := parseSchema(d.InputSchema)
	if !known || spec.mode == argObject {
		if !ok || len(sc.Properties) == 0 {
			return fmt.Sprintf("%s(input?: Record<string, unknown>): Promise<%s>", method, ret)
		}
		opt := ""
		if len(sc.Required) == 0 {
			opt = "?"
		}
		return fmt.Sprintf("%s(input%s: %s): Promise<%s>", method, opt, renderSchemaType(sc, sc, 0), ret)
	}
	switch spec.mode {
	case argPos1Opt, argPos1OptZero:
		p1Opt := ""
		if spec.mode == argPos1OptZero {
			p1Opt = "?"
		}
		p1Type := propType(sc, spec.pos1, "string")
		rest := renderObjectExcluding(sc, spec.pos1)
		if rest != "" {
			return fmt.Sprintf("%s(%s%s: %s, opts?: %s): Promise<%s>", method, spec.pos1, p1Opt, p1Type, rest, ret)
		}
		return fmt.Sprintf("%s(%s%s: %s): Promise<%s>", method, spec.pos1, p1Opt, p1Type, ret)
	case argPos2Opt:
		p1Type := propType(sc, spec.pos1, "string")
		p2Type := propType(sc, spec.pos2, "string")
		rest := renderObjectExcluding(sc, spec.pos1, spec.pos2)
		if rest != "" {
			return fmt.Sprintf("%s(%s: %s, %s: %s, opts?: %s): Promise<%s>", method, spec.pos1, p1Type, spec.pos2, p2Type, rest, ret)
		}
		return fmt.Sprintf("%s(%s: %s, %s: %s): Promise<%s>", method, spec.pos1, p1Type, spec.pos2, p2Type, ret)
	default:
		return fmt.Sprintf("%s(input?: unknown): Promise<%s>", method, ret)
	}
}

func pluginSignature(pt PluginTool) string {
	ret := "unknown"
	if out, ok := parseSchema(pt.OutputSchema); ok {
		ret = renderSchemaType(out, out, 0)
	}
	in, ok := parseSchema(pt.InputSchema)
	if !ok || (len(in.Properties) == 0 && len(in.AdditionalProperties) == 0) {
		return fmt.Sprintf("%s(): Promise<%s>", pt.ToolName, ret)
	}
	opt := ""
	if len(in.Required) == 0 {
		opt = "?"
	}
	return fmt.Sprintf("%s(input%s: %s): Promise<%s>", pt.ToolName, opt, renderSchemaType(in, in, 0), ret)
}

func parseSchema(raw json.RawMessage) (jsonSchema, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return jsonSchema{}, false
	}
	var sc jsonSchema
	if err := json.Unmarshal(raw, &sc); err != nil {
		return jsonSchema{}, false
	}
	return sc, true
}

func propType(root jsonSchema, name, fallback string) string {
	if p, ok := root.Properties[name]; ok {
		if t := renderSchemaType(p, root, 0); t != "" {
			return t
		}
	}
	return fallback
}

func renderObjectExcluding(root jsonSchema, skip ...string) string {
	if len(root.Properties) == 0 {
		return ""
	}
	keys := make([]string, 0, len(root.Properties))
	for k := range root.Properties {
		if !slices.Contains(skip, k) {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return ""
	}
	slices.Sort(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		p := root.Properties[k]
		parts = append(parts, fmt.Sprintf("%s?: %s", formatPropKey(k), renderSchemaType(p, root, 1)))
	}
	return "{ " + strings.Join(parts, "; ") + " }"
}

func renderSchemaType(sc, root jsonSchema, depth int) string {
	if depth >= maxSchemaDepth {
		return "unknown"
	}
	if sc.Ref != "" {
		if target, ok := resolveRef(sc.Ref, root); ok {
			return renderSchemaType(target, root, depth+1)
		}
		return "unknown"
	}
	if len(sc.Const) > 0 {
		return renderLiteral(sc.Const)
	}
	if len(sc.Enum) > 0 {
		vals := make([]string, 0, len(sc.Enum))
		for _, e := range sc.Enum {
			vals = append(vals, renderLiteral(e))
		}
		return strings.Join(vals, " | ")
	}
	if union := sc.AnyOf; len(union) > 0 {
		return renderUnion(union, root, depth)
	}
	if union := sc.OneOf; len(union) > 0 {
		return renderUnion(union, root, depth)
	}

	types := parseSchemaTypes(sc.Type)
	if len(types) > 1 {
		parts := make([]string, 0, len(types))
		for _, t := range types {
			cp := sc
			cp.Type = json.RawMessage(strconv.Quote(t))
			parts = append(parts, renderSchemaType(cp, root, depth+1))
		}
		return strings.Join(parts, " | ")
	}
	typ := ""
	if len(types) == 1 {
		typ = types[0]
	}
	if typ == "" {
		if len(sc.Properties) > 0 || len(sc.AdditionalProperties) > 0 {
			typ = "object"
		} else if sc.Items != nil {
			typ = "array"
		}
	}

	switch typ {
	case "string":
		return "string"
	case "number", "integer":
		return "number"
	case "boolean":
		return "boolean"
	case "null":
		return "null"
	case "array":
		if sc.Items == nil {
			return "unknown[]"
		}
		elem := renderSchemaType(*sc.Items, root, depth+1)
		if strings.Contains(elem, " | ") {
			return "(" + elem + ")[]"
		}
		return elem + "[]"
	case "object":
		return renderObjectType(sc, root, depth)
	default:
		return "unknown"
	}
}

func renderObjectType(sc, root jsonSchema, depth int) string {
	if len(sc.Properties) == 0 {
		if ap := strings.TrimSpace(string(sc.AdditionalProperties)); ap != "" && ap != "false" {
			if ap == "true" {
				return "Record<string, unknown>"
			}
			if sub, ok := parseSchema(sc.AdditionalProperties); ok {
				return "Record<string, " + renderSchemaType(sub, root, depth+1) + ">"
			}
		}
		return "Record<string, unknown>"
	}
	req := make(map[string]bool, len(sc.Required))
	for _, r := range sc.Required {
		req[r] = true
	}
	keys := slices.Sorted(maps.Keys(sc.Properties))
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		opt := "?"
		if req[k] {
			opt = ""
		}
		parts = append(parts, fmt.Sprintf("%s%s: %s", formatPropKey(k), opt, renderSchemaType(sc.Properties[k], root, depth+1)))
	}
	return "{ " + strings.Join(parts, "; ") + " }"
}

func renderUnion(members []jsonSchema, root jsonSchema, depth int) string {
	parts := make([]string, 0, len(members))
	for _, m := range members {
		parts = append(parts, renderSchemaType(m, root, depth+1))
	}
	return strings.Join(parts, " | ")
}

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
