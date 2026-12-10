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
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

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
