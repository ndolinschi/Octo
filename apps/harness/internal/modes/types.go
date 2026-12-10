// Package modes implements Octo's Claude Code-style built-in modes, custom
// plugin/local Mods, tool-policy glob evaluation, local JSON persistence, and
// octo.plugin/v1 .zip export.
package modes

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

// Built-in mode IDs and legacy aliases.
const (
	ModeDefault     = "default"
	ModeAcceptEdits = "accept_edits"
	ModePlan        = "plan"
	ModeBypass      = "bypass"

	// Legacy Octo mode IDs preserved for backwards compatibility.
	ModeAgent     = "agent"
	ModeAsk       = "ask"
	ModeAutopilot = "autopilot"

	// Enforcement labels exposed on SessionModeInfo and SSE events.
	EnforcementNative = "native"
	EnforcementOcto   = "octo"

	// Group & source constants on SessionModeInfo.
	GroupBuiltin = "builtin"
	GroupNative  = "native"
	GroupMod     = "mod"

	SourceBuiltin = "builtin"
	SourceACP     = "acp"
	SourcePlugin  = "plugin"
	SourceLocal   = "local"

	// ID prefixes for namespaced modes stored in sessions.mode.
	PrefixLocalMod  = "mod:"
	PrefixPluginMod = "ext:"
	PrefixACPMode   = "acp:"
)

// Sentinel errors returned by Store and ValidateSpec.
var (
	ErrNotFound = errors.New("modes: mod not found")
	ErrConflict = errors.New("modes: mod id already exists")
	ErrInvalid  = errors.New("modes: invalid mode specification")
)

var (
	modIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)

	reservedModeIDs = map[string]bool{
		ModeDefault:     true,
		ModeAcceptEdits: true,
		ModePlan:        true,
		ModeBypass:      true,
		ModeAgent:       true,
		ModeAsk:         true,
		ModeAutopilot:   true,
	}
)

// ToolPolicyEntry matches tool calls by canonical ToolKind (or "*") and optional
// glob path patterns.
type ToolPolicyEntry struct {
	ToolKind string   `json:"toolKind,omitempty"`
	Paths    []string `json:"paths,omitempty"`
	Reason   string   `json:"reason,omitempty"`
}

// ToolPolicy declares per-mode allow, deny, and ask tool rules.
type ToolPolicy struct {
	Allow []ToolPolicyEntry `json:"allow,omitempty"`
	Deny  []ToolPolicyEntry `json:"deny,omitempty"`
	Ask   []ToolPolicyEntry `json:"ask,omitempty"`
}

// ModeSpec is the canonical schema for a Mod used identically in plugin.json
// modes[], {dataDir}/mods.json, /v1/modes, .zip exports, and Settings > Modes.
type ModeSpec struct {
	ID           string      `json:"id"`
	Name         string      `json:"name"`
	Icon         string      `json:"icon,omitempty"`
	Description  string      `json:"description,omitempty"`
	BaseMode     string      `json:"baseMode,omitempty"`
	SystemPrompt string      `json:"systemPrompt,omitempty"`
	ToolPolicy   *ToolPolicy `json:"toolPolicy,omitempty"`
	Model        string      `json:"model,omitempty"`
	Hooks        []string    `json:"hooks,omitempty"`
	ACPMode      string      `json:"acpMode,omitempty"`
}

// LocalMod is a user-created mod stored in {dataDir}/mods.json.
type LocalMod struct {
	ModeSpec
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// PluginMod is a mod contributed by an active runtime extension.
type PluginMod struct {
	ModeSpec
	PluginID    string `json:"pluginId"`
	PluginName  string `json:"pluginName,omitempty"`
	QualifiedID string `json:"qualifiedId"`
}

// SessionModeInfo describes one selectable mode in a session's mode picker.
type SessionModeInfo struct {
	ID                   string `json:"id"`
	Label                string `json:"label"`
	Description          string `json:"description,omitempty"`
	Icon                 string `json:"icon,omitempty"`
	Group                string `json:"group"`
	Source               string `json:"source"`
	Enforcement          string `json:"enforcement"`
	RequiresConfirmation bool   `json:"requires_confirmation"`
	PluginID             string `json:"plugin_id,omitempty"`
	NativeID             string `json:"native_id,omitempty"`
	BaseMode             string `json:"base_mode,omitempty"`
}

// BuiltinModes returns the 4 Claude Code-style built-in modes in cycle order.
func BuiltinModes() []SessionModeInfo {
	return []SessionModeInfo{
		{
			ID:          ModeDefault,
			Label:       "Ask before edits",
			Description: "Prompts before edits and shell commands",
			Icon:        "shield",
			Group:       GroupBuiltin,
			Source:      SourceBuiltin,
			Enforcement: EnforcementOcto,
			BaseMode:    ModeDefault,
		},
		{
			ID:          ModeAcceptEdits,
			Label:       "Accept edits",
			Description: "Auto-approves in-project edits; asks before commands and network",
			Icon:        "pencil",
			Group:       GroupBuiltin,
			Source:      SourceBuiltin,
			Enforcement: EnforcementOcto,
			BaseMode:    ModeAcceptEdits,
		},
		{
			ID:          ModePlan,
			Label:       "Plan",
			Description: "Read-only exploration; produces an approvable plan",
			Icon:        "list-checks",
			Group:       GroupBuiltin,
			Source:      SourceBuiltin,
			Enforcement: EnforcementOcto,
			BaseMode:    ModePlan,
		},
		{
			ID:                   ModeBypass,
			Label:                "Bypass",
			Description:          "Auto-approves all tools without prompting",
			Icon:                 "zap",
			Group:                GroupBuiltin,
			Source:               SourceBuiltin,
			Enforcement:          EnforcementOcto,
			RequiresConfirmation: true,
			BaseMode:             ModeBypass,
		},
	}
}

// IsBuiltinMode reports whether id is one of the 4 canonical built-in modes.
func IsBuiltinMode(id string) bool {
	switch id {
	case ModeDefault, ModeAcceptEdits, ModePlan, ModeBypass:
		return true
	default:
		return false
	}
}

// IsLegacyMode reports whether id is a legacy Octo mode name.
func IsLegacyMode(id string) bool {
	switch id {
	case ModeAgent, ModeAsk, ModeAutopilot:
		return true
	default:
		return false
	}
}

// EffectiveBaseMode resolves a ModeSpec's BaseMode, defaulting empty to ModeDefault.
func (s ModeSpec) EffectiveBaseMode() string {
	if s.BaseMode == "" {
		return ModeDefault
	}
	return s.BaseMode
}

// Clone returns a deep copy of s.
func (s ModeSpec) Clone() ModeSpec {
	cp := s
	cp.Hooks = slices.Clone(s.Hooks)
	if s.ToolPolicy != nil {
		tp := ToolPolicy{
			Allow: clonePolicyEntries(s.ToolPolicy.Allow),
			Deny:  clonePolicyEntries(s.ToolPolicy.Deny),
			Ask:   clonePolicyEntries(s.ToolPolicy.Ask),
		}
		cp.ToolPolicy = &tp
	}
	return cp
}

func clonePolicyEntries(in []ToolPolicyEntry) []ToolPolicyEntry {
	if in == nil {
		return nil
	}
	out := make([]ToolPolicyEntry, len(in))
	for i, e := range in {
		e.Paths = slices.Clone(e.Paths)
		out[i] = e
	}
	return out
}

// QualifiedLocalID returns the session mode ID for a local mod.
func QualifiedLocalID(id string) string { return PrefixLocalMod + id }

// QualifiedPluginID returns the session mode ID for a plugin-contributed mod.
func QualifiedPluginID(pluginID, modeID string) string {
	return PrefixPluginMod + pluginID + ":" + modeID
}

// QualifiedACPID returns the session mode ID for an agent-specific native ACP mode.
func QualifiedACPID(nativeID string) string { return PrefixACPMode + nativeID }

// ValidateSpec checks all fields of a ModeSpec.
func ValidateSpec(s ModeSpec) error {
	if !modIDPattern.MatchString(s.ID) || strings.Contains(s.ID, "..") || strings.HasSuffix(s.ID, ".") {
		return fmt.Errorf("%w: invalid mode id %q", ErrInvalid, s.ID)
	}
	if reservedModeIDs[s.ID] {
		return fmt.Errorf("%w: mode id %q is reserved", ErrInvalid, s.ID)
	}
	name := strings.TrimSpace(s.Name)
	if name == "" || utf8.RuneCountInString(s.Name) > 60 {
		return fmt.Errorf("%w: mode name must be 1..60 characters", ErrInvalid)
	}
	for _, r := range s.Name {
		if unicode.IsControl(r) {
			return fmt.Errorf("%w: mode name contains control characters", ErrInvalid)
		}
	}
	if utf8.RuneCountInString(s.Description) > 240 {
		return fmt.Errorf("%w: mode description must be at most 240 characters", ErrInvalid)
	}
	if s.BaseMode != "" && !IsBuiltinMode(s.BaseMode) {
		return fmt.Errorf("%w: baseMode %q must be default, accept_edits, plan, or bypass", ErrInvalid, s.BaseMode)
	}
	if utf8.RuneCountInString(s.SystemPrompt) > 32_000 {
		return fmt.Errorf("%w: systemPrompt exceeds 32000 characters", ErrInvalid)
	}
	if s.ToolPolicy != nil {
		for label, entries := range map[string][]ToolPolicyEntry{
			"allow": s.ToolPolicy.Allow,
			"deny":  s.ToolPolicy.Deny,
			"ask":   s.ToolPolicy.Ask,
		} {
			for i, e := range entries {
				if err := validatePolicyEntry(e); err != nil {
					return fmt.Errorf("%w: toolPolicy.%s[%d]: %v", ErrInvalid, label, i, err)
				}
			}
		}
	}
	return nil
}

func validatePolicyEntry(e ToolPolicyEntry) error {
	if e.ToolKind != "" && e.ToolKind != "*" && !middleware.ValidToolKind(middleware.ToolKind(e.ToolKind)) {
		return fmt.Errorf("invalid toolKind %q", e.ToolKind)
	}
	if e.ToolKind == "" && len(e.Paths) == 0 {
		return errors.New("must specify toolKind or paths")
	}
	for _, p := range e.Paths {
		if strings.TrimSpace(p) == "" {
			return errors.New("empty path pattern")
		}
		if strings.ContainsRune(p, '\x00') {
			return errors.New("null byte in path pattern")
		}
	}
	return nil
}
