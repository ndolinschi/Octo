package extensions

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

var (
	toolNamePattern = regexp.MustCompile(`^[a-z][a-zA-Z0-9_]{0,63}$`)

	jsReservedToolNames = map[string]bool{
		"await": true, "break": true, "case": true, "catch": true, "class": true,
		"const": true, "continue": true, "debugger": true, "default": true, "delete": true,
		"do": true, "else": true, "enum": true, "export": true, "extends": true,
		"false": true, "finally": true, "for": true, "function": true, "if": true,
		"import": true, "in": true, "instanceof": true, "let": true, "new": true,
		"null": true, "return": true, "static": true, "super": true, "switch": true,
		"this": true, "throw": true, "true": true, "try": true, "typeof": true,
		"var": true, "void": true, "while": true, "with": true, "yield": true,
		"constructor": true, "prototype": true, "__proto__": true,
	}
)

func validateModes(m *Manifest) error {
	seen := make(map[string]bool, len(m.Modes))
	for _, spec := range m.Modes {
		if err := modes.ValidateSpec(spec); err != nil {
			return fmt.Errorf("%w: %v", ErrManifestInvalid, err)
		}
		if seen[spec.ID] {
			return fmt.Errorf("%w: duplicate mode id %q", ErrManifestInvalid, spec.ID)
		}
		seen[spec.ID] = true
	}
	return nil
}

func validateTools(m *Manifest) error {
	if len(m.Tools) == 0 {
		return nil
	}
	if m.Backend == nil {
		return fmt.Errorf("%w: tools requires a backend", ErrManifestInvalid)
	}
	if !m.HasPermission(PermToolsProvide) {
		return fmt.Errorf("%w: tools requires %q permission", ErrManifestInvalid, PermToolsProvide)
	}
	seen := make(map[string]bool, len(m.Tools))
	for i := range m.Tools {
		t := &m.Tools[i]
		if !toolNamePattern.MatchString(t.Name) || jsReservedToolNames[t.Name] {
			return fmt.Errorf("%w: invalid tool name %q", ErrManifestInvalid, t.Name)
		}
		if seen[t.Name] {
			return fmt.Errorf("%w: duplicate tool name %q", ErrManifestInvalid, t.Name)
		}
		seen[t.Name] = true
		if strings.TrimSpace(t.Description) == "" || utf8.RuneCountInString(t.Description) > 500 {
			return fmt.Errorf("%w: tool %q description must be 1..500 characters", ErrManifestInvalid, t.Name)
		}
		if t.TimeoutMs < 0 {
			return fmt.Errorf("%w: tool %q timeoutMs must be >= 0", ErrManifestInvalid, t.Name)
		}
		if len(t.InputSchema) == 0 {
			t.InputSchema = json.RawMessage(`{"type":"object","properties":{}}`)
		} else {
			var obj map[string]any
			if err := json.Unmarshal(t.InputSchema, &obj); err != nil || obj == nil {
				return fmt.Errorf("%w: tool %q inputSchema must be a JSON object", ErrManifestInvalid, t.Name)
			}
		}
		if len(t.OutputSchema) > 0 {
			var obj map[string]any
			if err := json.Unmarshal(t.OutputSchema, &obj); err != nil || obj == nil {
				return fmt.Errorf("%w: tool %q outputSchema must be a JSON object", ErrManifestInvalid, t.Name)
			}
		}
	}
	return nil
}

func cloneToolSpecs(in []ToolSpec) []ToolSpec {
	if in == nil {
		return nil
	}
	out := make([]ToolSpec, len(in))
	for i, t := range in {
		t.InputSchema = slices.Clone(t.InputSchema)
		t.OutputSchema = slices.Clone(t.OutputSchema)
		out[i] = t
	}
	return out
}

func cloneModeSpecs(in []modes.ModeSpec) []modes.ModeSpec {
	if in == nil {
		return nil
	}
	out := make([]modes.ModeSpec, len(in))
	for i, m := range in {
		out[i] = m.Clone()
	}
	return out
}
