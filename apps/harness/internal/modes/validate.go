package modes

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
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
