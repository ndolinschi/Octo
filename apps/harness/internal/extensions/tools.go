package extensions

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

// ToolSpec declares a custom tool exposed by a plugin backend for Code Mode
// (`plugins.<camelId>.<name>`) and plugin tool invocation (`tool/call`).
type ToolSpec struct {
	Name         string          `json:"name"`
	Description  string          `json:"description"`
	InputSchema  json.RawMessage `json:"inputSchema,omitempty"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	ReadOnly     bool            `json:"readOnly,omitempty"`
	TimeoutMs    int             `json:"timeoutMs,omitempty"`
}

// ToolCallMeta carries execution context into a plugin backend's `tool/call` RPC.
type ToolCallMeta struct {
	ProjectID string `json:"projectId,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
	AgentID   string `json:"agentId,omitempty"`
	TurnID    string `json:"turnId,omitempty"`
	ToolUseID string `json:"toolUseId,omitempty"`
}

// PluginTool is an active plugin's validated tool specification.
type PluginTool struct {
	PluginID   string
	PluginName string
	Spec       ToolSpec
}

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

// ActiveModes returns all modes contributed by currently active extensions,
// sorted by (PluginID, ModeSpec.ID).
func (m *Manager) ActiveModes() []modes.PluginMod {
	if m == nil {
		return nil
	}
	var out []modes.PluginMod
	for _, rec := range m.store.List() {
		if !rec.Enabled || rec.Status != StatusActive || len(rec.Manifest.Modes) == 0 {
			continue
		}
		for _, spec := range rec.Manifest.Modes {
			out = append(out, modes.PluginMod{
				ModeSpec:    spec.Clone(),
				PluginID:    rec.ID,
				PluginName:  rec.Name,
				QualifiedID: modes.QualifiedPluginID(rec.ID, spec.ID),
			})
		}
	}
	return out
}

// ActiveTools returns all tools contributed by currently active extensions that
// hold tools:provide and have an active backend worker, sorted by PluginID.
func (m *Manager) ActiveTools() []PluginTool {
	if m == nil {
		return nil
	}
	var out []PluginTool
	for _, rec := range m.store.List() {
		if !rec.Enabled || rec.Status != StatusActive || len(rec.Manifest.Tools) == 0 {
			continue
		}
		if !rec.Manifest.HasPermission(PermToolsProvide) || m.worker(rec.ID) == nil {
			continue
		}
		for _, t := range rec.Manifest.Tools {
			cp := t
			cp.InputSchema = slices.Clone(t.InputSchema)
			cp.OutputSchema = slices.Clone(t.OutputSchema)
			out = append(out, PluginTool{
				PluginID:   rec.ID,
				PluginName: rec.Name,
				Spec:       cp,
			})
		}
	}
	return out
}

// CallTool invokes a tool declared in pluginID's manifest via JSON-RPC `tool/call`.
func (m *Manager) CallTool(ctx context.Context, pluginID, toolName string, input json.RawMessage, meta ToolCallMeta) (output string, isError bool, err error) {
	rec, ok := m.store.Get(pluginID)
	if !ok {
		return "", false, fmt.Errorf("%w: plugin %q", ErrNotFound, pluginID)
	}
	if !rec.Manifest.HasPermission(PermToolsProvide) {
		return "", false, fmt.Errorf("%w: plugin %q lacks %q permission", ErrPermissionDenied, pluginID, PermToolsProvide)
	}
	var spec *ToolSpec
	for i := range rec.Manifest.Tools {
		if rec.Manifest.Tools[i].Name == toolName {
			spec = &rec.Manifest.Tools[i]
			break
		}
	}
	if spec == nil {
		return "", false, fmt.Errorf("%w: tool %q on plugin %q", ErrNotFound, toolName, pluginID)
	}
	w := m.worker(pluginID)
	if w == nil || !rec.Enabled || rec.Status != StatusActive {
		return "", false, fmt.Errorf("%w: plugin %q backend is not active", ErrWorkerFailed, pluginID)
	}
	timeout := 15 * time.Second
	if spec.TimeoutMs > 0 {
		timeout = time.Duration(spec.TimeoutMs) * time.Millisecond
	} else if rec.Manifest.Backend != nil && rec.Manifest.Backend.TimeoutMs > 0 {
		timeout = time.Duration(rec.Manifest.Backend.TimeoutMs) * time.Millisecond
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return w.CallTool(callCtx, toolName, input, meta)
}

func decodeToolCallResult(raw json.RawMessage) (output string, isError bool, err error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", false, nil
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(raw, &obj) == nil && obj != nil {
		outRaw, hasOut := obj["output"]
		errRaw, hasErr := obj["isError"]
		if hasOut || hasErr {
			if hasErr {
				_ = json.Unmarshal(errRaw, &isError)
			}
			if !hasOut || string(outRaw) == "null" {
				return "", isError, nil
			}
			var s string
			if json.Unmarshal(outRaw, &s) == nil {
				return s, isError, nil
			}
			return string(outRaw), isError, nil
		}
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, false, nil
	}
	return trimmed, false, nil
}
