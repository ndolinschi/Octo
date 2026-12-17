package orchestrator

import (
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// resolveMod looks up a qualified mod ID ("mod:<id>" or "ext:<pluginId>:<modeId>")
// in the local mods store or active plugin modes.
func (o *Orchestrator) resolveMod(modeID string) (*modes.ModeSpec, bool) {
	if o == nil {
		return nil, false
	}
	if localID, ok := strings.CutPrefix(modeID, modes.PrefixLocalMod); ok && o.opts.Modes != nil {
		if m, err := o.opts.Modes.Get(localID); err == nil {
			cp := m.ModeSpec.Clone()
			return &cp, true
		}
		return nil, false
	}
	if rest, ok := strings.CutPrefix(modeID, modes.PrefixPluginMod); ok && o.opts.PluginModes != nil {
		pluginID, modID, hasColon := strings.Cut(rest, ":")
		if !hasColon {
			return nil, false
		}
		for _, pm := range o.opts.PluginModes.ActiveModes() {
			if pm.PluginID == pluginID && pm.ID == modID {
				cp := pm.ModeSpec.Clone()
				return &cp, true
			}
		}
		return nil, false
	}
	return nil, false
}

// effectiveBaseMode returns the built-in permission/behavior mode underlying modeID.
func (o *Orchestrator) effectiveBaseMode(modeID string) string {
	switch modeID {
	case "", projectstore.ModeAgent:
		return projectstore.ModeAgent
	case modes.ModeDefault, modes.ModeAcceptEdits, modes.ModePlan, modes.ModeBypass,
		projectstore.ModeAsk, projectstore.ModeAutopilot:
		return modeID
	}
	if spec, ok := o.resolveMod(modeID); ok {
		return spec.EffectiveBaseMode()
	}
	if nativeID, ok := strings.CutPrefix(modeID, modes.PrefixACPMode); ok {
		if isReadOnlySessionMode(nativeID) {
			return modes.ModePlan
		}
		if acceptsOnlyEdits(nativeID) {
			return modes.ModeAcceptEdits
		}
		if selfApproving(nativeID) {
			return modes.ModeBypass
		}
		return modes.ModeDefault
	}
	return modes.ModeDefault
}

// modeRequiresConfirmation reports whether switching to modeID requires explicit
// user confirmation (Bypass or any Mod based on Bypass).
func (o *Orchestrator) modeRequiresConfirmation(modeID string) bool {
	if modeID == modes.ModeBypass {
		return true
	}
	if spec, ok := o.resolveMod(modeID); ok {
		return spec.EffectiveBaseMode() == modes.ModeBypass
	}
	if nativeID, ok := strings.CutPrefix(modeID, modes.PrefixACPMode); ok {
		return selfApproving(nativeID) && !acceptsOnlyEdits(nativeID)
	}
	return false
}

// mapBuiltinToACPMode finds an advertised ACP native mode matching one of the 4
// canonical Octo built-in modes. Returns "" when the agent advertises no match.
func mapBuiltinToACPMode(advertised []acp.SessionMode, builtin string) string {
	if len(advertised) == 0 {
		return ""
	}
	switch builtin {
	case modes.ModeDefault:
		return askingMode(advertised)
	case modes.ModeAcceptEdits:
		return acceptEditsMode(advertised)
	case modes.ModePlan:
		return pickSessionMode(advertised, projectstore.ModePlan)
	case modes.ModeBypass:
		for _, m := range advertised {
			if isReadOnlySessionMode(m.ID) || isReadOnlySessionMode(m.Name) {
				continue
			}
			if acceptsOnlyEdits(m.ID) || acceptsOnlyEdits(m.Name) {
				continue
			}
			if selfApproving(m.ID) || selfApproving(m.Name) {
				return m.ID
			}
		}
		return ""
	case projectstore.ModeAsk:
		return pickSessionMode(advertised, projectstore.ModeAsk)
	default:
		return ""
	}
}

// mapACPModeToCanonical maps an ACP agent's native mode ID back to one of the 4
// canonical Octo built-ins when it corresponds cleanly, else "acp:<nativeID>".
func mapACPModeToCanonical(nativeID string) string {
	id := strings.TrimSpace(nativeID)
	if id == "" {
		return ""
	}
	low := strings.ToLower(id)
	switch {
	case strings.Contains(low, "plan"):
		return modes.ModePlan
	case acceptsOnlyEdits(low):
		return modes.ModeAcceptEdits
	case selfApproving(low):
		return modes.ModeBypass
	case low == "default" || low == "agent" || low == "code" || strings.HasSuffix(low, "#agent") || strings.HasSuffix(low, "#code"):
		return modes.ModeDefault
	default:
		return modes.QualifiedACPID(id)
	}
}

// effectiveSessionMode resolves the built-in session mode used for display and
// approval enforcement when the stored mode is empty or legacy "agent".
func effectiveSessionMode(storedMode, projectMode, projectAccess string) string {
	m := storedMode
	if m == "" {
		m = projectMode
	}
	switch m {
	case "", projectstore.ModeAgent:
		switch projectAccess {
		case projectstore.AccessAcceptEdits:
			return modes.ModeAcceptEdits
		case projectstore.AccessFull:
			return modes.ModeBypass
		default:
			return modes.ModeDefault
		}
	default:
		return m
	}
}

// canonicalizeDisplayedMode turns a stored session mode into the canonical
// display mode ID for the mode picker.
func canonicalizeDisplayedMode(storedMode, projectMode, projectAccess string) string {
	return effectiveSessionMode(storedMode, projectMode, projectAccess)
}
