package orchestrator

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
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

// sessionModesBase holds project-level defaults and static plugin/local modes
// loaded once per SessionViews batch (or single SessionView) without reading
// project instructions, folders, or notes.
type sessionModesBase struct {
	projectOrch string
	projectMode string
	projectAcc  string
	extraModes  []modes.SessionModeInfo
}

func (o *Orchestrator) loadSessionModesBase(ctx context.Context, db *projectstore.DB) (sessionModesBase, error) {
	defs, err := db.SessionProjectDefaults(ctx)
	if err != nil {
		return sessionModesBase{}, err
	}
	modelsCfg := config.DefaultModels()
	if defs.ModelsJSON != "" {
		_ = json.Unmarshal([]byte(defs.ModelsJSON), &modelsCfg)
	}
	base := sessionModesBase{
		projectOrch: modelsCfg.Orchestrator,
		projectMode: defs.Mode,
		projectAcc:  defs.Access,
	}
	if o.opts.PluginModes != nil {
		for _, pm := range o.opts.PluginModes.ActiveModes() {
			bm := pm.EffectiveBaseMode()
			base.extraModes = append(base.extraModes, modes.SessionModeInfo{
				ID:                   pm.QualifiedID,
				Label:                pm.Name,
				Description:          pm.Description,
				Icon:                 pm.Icon,
				Group:                modes.GroupMod,
				Source:               modes.SourcePlugin,
				Enforcement:          modes.EnforcementOcto,
				RequiresConfirmation: bm == modes.ModeBypass,
				PluginID:             pm.PluginID,
				BaseMode:             bm,
			})
		}
	}
	if o.opts.Modes != nil {
		for _, lm := range o.opts.Modes.List() {
			bm := lm.EffectiveBaseMode()
			base.extraModes = append(base.extraModes, modes.SessionModeInfo{
				ID:                   modes.QualifiedLocalID(lm.ID),
				Label:                lm.Name,
				Description:          lm.Description,
				Icon:                 lm.Icon,
				Group:                modes.GroupMod,
				Source:               modes.SourceLocal,
				Enforcement:          modes.EnforcementOcto,
				RequiresConfirmation: bm == modes.ModeBypass,
				BaseMode:             bm,
			})
		}
	}
	return base, nil
}

func (o *Orchestrator) effectiveSessionOrch(projectOrch, sessionModel string) string {
	m := projectOrch
	if sessionModel != "" {
		m = sessionModel
	}
	return o.EffectiveOrchestrator(m)
}

func (o *Orchestrator) sessionAdvertisedACPModesFast(pid, sid, projectOrch, sessionModel string) (isACP bool, agentID string, advertised []acp.SessionMode, curNative string) {
	eff := o.effectiveSessionOrch(projectOrch, sessionModel)
	id, _, ok := plugins.ParseACPRef(eff)
	if !ok {
		return false, "", nil, ""
	}
	isACP = true
	agentID = id
	if s := o.acp.lookup(skey(pid, sid)); s != nil {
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

// sessionAdvertisedACPModes returns the ACP native modes currently known for a
// main session (live orchSession first, else cached by plugin ID).
func (o *Orchestrator) sessionAdvertisedACPModes(ctx context.Context, db *projectstore.DB, sid string) (isACP bool, agentID string, advertised []acp.SessionMode, curNative string) {
	defs, err := db.SessionProjectDefaults(ctx)
	if err != nil {
		return false, "", nil, ""
	}
	modelsCfg := config.DefaultModels()
	if defs.ModelsJSON != "" {
		_ = json.Unmarshal([]byte(defs.ModelsJSON), &modelsCfg)
	}
	sessionModel, _, _ := db.SessionModel(ctx, sid)
	return o.sessionAdvertisedACPModesFast(db.ID(), sid, modelsCfg.Orchestrator, sessionModel)
}

func (o *Orchestrator) buildSessionModesReportFromBase(base sessionModesBase, pid, sid, sessionModel, storedMode string) SessionModesReport {
	isACP, _, advertised, _ := o.sessionAdvertisedACPModesFast(pid, sid, base.projectOrch, sessionModel)

	list := modes.BuiltinModes()
	if isACP && len(advertised) > 0 {
		mappedNative := make(map[string]bool, len(list))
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
	if len(base.extraModes) > 0 {
		list = append(list, base.extraModes...)
	}

	cur := canonicalizeDisplayedMode(storedMode, base.projectMode, base.projectAcc)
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
	}
}

// buildSessionModesReport assembles the complete SessionModeInfo list and
// active mode enforcement for a main session.
func (o *Orchestrator) buildSessionModesReport(ctx context.Context, db *projectstore.DB, sid string) (SessionModesReport, error) {
	base, err := o.loadSessionModesBase(ctx, db)
	if err != nil {
		return SessionModesReport{}, err
	}
	sessionModel, storedMode, err := db.SessionModel(ctx, sid)
	if err != nil {
		return SessionModesReport{}, err
	}
	return o.buildSessionModesReportFromBase(base, db.ID(), sid, sessionModel, storedMode), nil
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
