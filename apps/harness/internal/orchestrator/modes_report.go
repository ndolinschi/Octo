package orchestrator

import (
	"context"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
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
