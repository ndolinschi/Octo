package orchestrator

import (
	"context"
	"errors"
	"log/slog"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// SessionModesReport is returned by Orchestrator.SessionModes.
type SessionModesReport struct {
	CurrentMode string                  `json:"current_mode"`
	Enforcement string                  `json:"enforcement"`
	Modes       []modes.SessionModeInfo `json:"modes"`
}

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

// canonicalizeDisplayedMode turns a stored session mode ("" or legacy "agent")
// into the canonical display mode ID for the mode picker, honoring project.access
// when legacy "agent" is in effect.
func canonicalizeDisplayedMode(storedMode, projectMode, projectAccess string) string {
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
			return modes.ModeDefault
		default:
			return modes.ModeDefault
		}
	default:
		return m
	}
}

// sessionAdvertisedACPModes returns the ACP native modes currently known for a
// main session (live orchSession first, else cached by plugin ID).
func (o *Orchestrator) sessionAdvertisedACPModes(ctx context.Context, db *projectstore.DB, sid string) (isACP bool, agentID string, advertised []acp.SessionMode, curNative string) {
	rt, err := o.newSessionRuntime(ctx, db, sid)
	if err != nil || !rt.isACPOrchestrator() {
		return false, "", nil, ""
	}
	id, _, ok := plugins.ParseACPRef(rt.models.Orchestrator)
	if !ok {
		return false, "", nil, ""
	}
	isACP = true
	agentID = id
	if s := o.acp.lookup(skey(db.ID(), sid)); s != nil {
		s.mu.Lock()
		if len(s.modes) > 0 {
			advertised = make([]acp.SessionMode, len(s.modes))
			copy(advertised, s.modes)
		}
		curNative = s.curMode
		s.mu.Unlock()
	}
	if len(advertised) == 0 {
		cached, _ := o.acp.knownModes(id)
		advertised = cached
	}
	return isACP, agentID, advertised, curNative
}

// buildSessionModesReport assembles the complete SessionModeInfo list and
// active mode enforcement for a main session.
func (o *Orchestrator) buildSessionModesReport(ctx context.Context, db *projectstore.DB, sid string) (SessionModesReport, error) {
	info, err := db.Info(ctx)
	if err != nil {
		return SessionModesReport{}, err
	}
	_, storedMode, err := db.SessionModel(ctx, sid)
	if err != nil {
		return SessionModesReport{}, err
	}
	isACP, _, advertised, _ := o.sessionAdvertisedACPModes(ctx, db, sid)

	list := modes.BuiltinModes()
	mappedNative := map[string]bool{}
	if isACP && len(advertised) > 0 {
		for i := range list {
			if nid := mapBuiltinToACPMode(advertised, list[i].ID); nid != "" {
				list[i].Enforcement = modes.EnforcementNative
				list[i].NativeID = nid
				mappedNative[nid] = true
			}
		}
		for _, am := range advertised {
			if mappedNative[am.ID] {
				continue
			}
			label := strings.TrimSpace(am.Name)
			if label == "" {
				label = am.ID
			}
			list = append(list, modes.SessionModeInfo{
				ID:                   modes.QualifiedACPID(am.ID),
				Label:                label,
				Description:          am.Description,
				Group:                modes.GroupNative,
				Source:               modes.SourceACP,
				Enforcement:          modes.EnforcementNative,
				RequiresConfirmation: selfApproving(am.ID) && !acceptsOnlyEdits(am.ID),
				NativeID:             am.ID,
			})
		}
	}

	if o.opts.PluginModes != nil {
		for _, pm := range o.opts.PluginModes.ActiveModes() {
			base := pm.EffectiveBaseMode()
			list = append(list, modes.SessionModeInfo{
				ID:                   pm.QualifiedID,
				Label:                pm.Name,
				Description:          pm.Description,
				Icon:                 pm.Icon,
				Group:                modes.GroupMod,
				Source:               modes.SourcePlugin,
				Enforcement:          modes.EnforcementOcto,
				RequiresConfirmation: base == modes.ModeBypass,
				PluginID:             pm.PluginID,
				BaseMode:             base,
			})
		}
	}

	if o.opts.Modes != nil {
		for _, lm := range o.opts.Modes.List() {
			base := lm.EffectiveBaseMode()
			list = append(list, modes.SessionModeInfo{
				ID:                   modes.QualifiedLocalID(lm.ID),
				Label:                lm.Name,
				Description:          lm.Description,
				Icon:                 lm.Icon,
				Group:                modes.GroupMod,
				Source:               modes.SourceLocal,
				Enforcement:          modes.EnforcementOcto,
				RequiresConfirmation: base == modes.ModeBypass,
				BaseMode:             base,
			})
		}
	}

	cur := canonicalizeDisplayedMode(storedMode, info.Mode, info.Access)
	enforcement := modes.EnforcementOcto
	for _, item := range list {
		if item.ID == cur {
			enforcement = item.Enforcement
			break
		}
	}
	return SessionModesReport{
		CurrentMode: cur,
		Enforcement: enforcement,
		Modes:       list,
	}, nil
}

// SessionModes returns the available modes, current mode, and enforcement for a
// main session ("" resolves to the project's default session).
func (o *Orchestrator) SessionModes(ctx context.Context, pid, sid string) (SessionModesReport, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return SessionModesReport{}, err
	}
	if sid, err = o.mainSession(ctx, db, sid); err != nil {
		return SessionModesReport{}, err
	}
	return o.buildSessionModesReport(ctx, db, sid)
}

// SetSessionMode validates and persists a main session's mode, syncs live ACP
// sessions via session/set_mode when mapped to a native mode, and broadcasts
// session.mode_updated + session.updated.
func (o *Orchestrator) SetSessionMode(ctx context.Context, pid, sid, modeID string, confirmed, isRemote bool) (SessionView, SessionModesReport, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return SessionView{}, SessionModesReport{}, err
	}
	if sid, err = o.mainSession(ctx, db, sid); err != nil {
		return SessionView{}, SessionModesReport{}, err
	}
	modeID = strings.TrimSpace(modeID)
	if modeID == "" {
		return SessionView{}, SessionModesReport{}, sessionErr("mode_not_found", "", "mode is required")
	}

	report, err := o.buildSessionModesReport(ctx, db, sid)
	if err != nil {
		return SessionView{}, SessionModesReport{}, err
	}

	var matched *modes.SessionModeInfo
	for i := range report.Modes {
		if report.Modes[i].ID == modeID {
			matched = &report.Modes[i]
			break
		}
	}
	if matched == nil && !modes.IsLegacyMode(modeID) {
		return SessionView{}, SessionModesReport{}, sessionErr("mode_not_found", "", "unknown mode "+modeID)
	}

	if o.modeRequiresConfirmation(modeID) {
		if isRemote {
			return SessionView{}, SessionModesReport{}, sessionErr("bypass_remote_denied", "", "bypass mode cannot be enabled from a remote device")
		}
		if !confirmed {
			return SessionView{}, SessionModesReport{}, sessionErr("mode_confirmation_required", "", "set confirmed: true to enable bypass mode")
		}
	}

	if err := db.SetSessionSettings(ctx, sid, "", &modeID, nil); err != nil {
		return SessionView{}, SessionModesReport{}, err
	}

	// If a live idle ACP session is running for (pid, sid) and modeID maps to an
	// advertised native mode, call session/set_mode immediately so the agent
	// reflects the switch right away.
	if s := o.acp.lookup(skey(pid, sid)); s != nil {
		s.mu.Lock()
		client, sessID, busy, advertised := s.client, s.sessID, s.busy, s.modes
		s.mu.Unlock()
		if client != nil && sessID != "" && !busy {
			if target := o.resolveACPTargetMode(modeID, advertised); target != "" {
				if err := client.SetMode(ctx, sessID, target); err != nil {
					slog.Warn("acp: live session/set_mode failed; falling back to Octo enforcement",
						"project", pid, "session", sid, "mode", target, "err", err)
				} else {
					s.mu.Lock()
					s.curMode = target
					s.mu.Unlock()
				}
			}
		}
	}

	updatedReport, err := o.buildSessionModesReport(ctx, db, sid)
	if err != nil {
		return SessionView{}, SessionModesReport{}, err
	}
	info, err := db.SessionInfoOf(ctx, sid)
	if err != nil {
		return SessionView{}, SessionModesReport{}, err
	}
	view := o.SessionView(ctx, db, info)
	o.publishModeUpdated(pid, sid, updatedReport, view)
	return view, updatedReport, nil
}

func (o *Orchestrator) resolveACPTargetMode(modeID string, advertised []acp.SessionMode) string {
	if len(advertised) == 0 {
		return ""
	}
	if nativeID, ok := strings.CutPrefix(modeID, modes.PrefixACPMode); ok {
		for _, m := range advertised {
			if m.ID == nativeID {
				return nativeID
			}
		}
		return ""
	}
	if spec, ok := o.resolveMod(modeID); ok {
		if spec.ACPMode != "" {
			for _, m := range advertised {
				if m.ID == spec.ACPMode {
					return spec.ACPMode
				}
			}
		}
		return mapBuiltinToACPMode(advertised, spec.EffectiveBaseMode())
	}
	return mapBuiltinToACPMode(advertised, modeID)
}

func (o *Orchestrator) publishModeUpdated(pid, sid string, rep SessionModesReport, view SessionView) {
	o.hub.Publish(pid, events.SessionModeUpdated, map[string]any{
		"session_id":      sid,
		"mode":            rep.CurrentMode,
		"enforcement":     rep.Enforcement,
		"available_modes": rep.Modes,
	})
	o.hub.Publish(pid, events.SessionUpdated, map[string]any{"session": view})
	o.publishBus(eventbus.TopicSessionModeChanged, pid, sid, map[string]any{
		"sessionId":   sid,
		"mode":        rep.CurrentMode,
		"enforcement": rep.Enforcement,
	})
}

// syncACPModeUpdate handles an unsolicited `current_mode_update` notification
// from an ACP agent by syncing SQLite sessions.mode (unless an Octo Mod is
// active) and broadcasting session.mode_updated + session.updated to the UI.
func (o *Orchestrator) syncACPModeUpdate(pid, sid, nativeModeID string) {
	if o == nil || pid == "" || sid == "" || nativeModeID == "" {
		return
	}
	c, cancel := dbCtx(context.Background())
	defer cancel()
	db, err := o.store.Get(c, pid)
	if err != nil {
		return
	}
	_, storedMode, err := db.SessionModel(c, sid)
	if err != nil {
		return
	}
	// Do not clobber an explicit Octo Mod when the underlying ACP agent emits its
	// own base mode notification.
	if strings.HasPrefix(storedMode, modes.PrefixLocalMod) || strings.HasPrefix(storedMode, modes.PrefixPluginMod) {
		return
	}
	canonical := mapACPModeToCanonical(nativeModeID)
	if canonical == "" {
		return
	}
	if canonical == modes.ModeDefault && (storedMode == "" || storedMode == projectstore.ModeAgent) {
		info, ierr := db.Info(c)
		_, _, advertised, _ := o.sessionAdvertisedACPModes(c, db, sid)
		if ierr != nil || info.Access != projectstore.AccessSupervised || len(advertised) == 0 {
			return
		}
	}
	if canonical != storedMode {
		if err := db.SetSessionSettings(c, sid, "", &canonical, nil); err != nil {
			slog.Warn("acp: sync current_mode_update to sqlite failed", "project", pid, "session", sid, "mode", canonical, "err", err)
			return
		}
	}
	rep, err := o.buildSessionModesReport(c, db, sid)
	if err != nil {
		return
	}
	info, err := db.SessionInfoOf(c, sid)
	if err != nil {
		return
	}
	o.publishModeUpdated(pid, sid, rep, o.SessionView(c, db, info))
}

// ApprovePlanWithMode approves planID, optionally switches the session's
// persisted mode to nextMode (defaulting to legacy ModeAgent when empty), emits
// mode update events, and starts execution with the plan pinned.
func (o *Orchestrator) ApprovePlanWithMode(ctx context.Context, pid, planID, nextMode string, confirmed, isRemote bool) (projectstore.Plan, projectstore.Message, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return projectstore.Plan{}, projectstore.Message{}, err
	}
	p, err := db.Plan(ctx, planID)
	if err != nil {
		return p, projectstore.Message{}, err
	}
	if p.Status != projectstore.PlanPending {
		return p, projectstore.Message{}, ErrPlanNotPending
	}
	if p.SessionID != "" && o.RunningSession(pid, p.SessionID) || p.SessionID == "" && o.Running(pid) {
		return p, projectstore.Message{}, ErrTurnInProgress
	}

	targetMode := projectstore.ModeAgent
	if trimmed := strings.TrimSpace(nextMode); trimmed != "" {
		sid := p.SessionID
		if sid == "" {
			if sid, err = db.DefaultSessionID(ctx); err != nil {
				return p, projectstore.Message{}, err
			}
		}
		if _, _, serr := o.SetSessionMode(ctx, pid, sid, trimmed, confirmed, isRemote); serr != nil {
			return p, projectstore.Message{}, serr
		}
		targetMode = trimmed
	}

	msg, err := o.StartWith(ctx, pid, approvePrompt, StartOpts{SessionID: p.SessionID, Mode: targetMode, PlanText: p.Text})
	if err != nil {
		return p, msg, err
	}
	if p, err = db.ApprovePlan(ctx, planID); err != nil && !errors.Is(err, projectstore.ErrPlanNotPending) {
		return p, msg, err
	}
	o.hub.Publish(pid, events.PlanApproved, map[string]any{"plan": p, "next_mode": targetMode})
	return p, msg, nil
}
