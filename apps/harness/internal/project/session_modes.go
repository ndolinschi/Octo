package project

import (
	"context"
	"errors"

	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

type sessionModesController interface {
	SessionModes(ctx context.Context, pid, sid string) (orchestrator.SessionModesReport, error)
	SetSessionMode(ctx context.Context, pid, sid, modeID string, confirmed, isRemote bool) (orchestrator.SessionView, orchestrator.SessionModesReport, error)
	ModeRequiresConfirmation(modeID string) bool
}

// SessionModes is GET /v1/projects/{pid}/sessions/{sid}/modes (and /modes for the default session).
func (s *Service) SessionModes(ctx context.Context, pid, sid string) (orchestrator.SessionModesReport, error) {
	db, err := s.db(ctx, pid)
	if err != nil {
		return orchestrator.SessionModesReport{}, err
	}
	if sid, err = s.mainSessionID(ctx, db, sid); err != nil {
		return orchestrator.SessionModesReport{}, err
	}
	ctrl, ok := s.turns.(sessionModesController)
	if !ok {
		return orchestrator.SessionModesReport{}, of(KindInvalid, usererr.Generic("invalid_request", "session modes unavailable"))
	}
	rep, err := ctrl.SessionModes(ctx, pid, sid)
	if err != nil {
		return orchestrator.SessionModesReport{}, sessionErr(err)
	}
	return rep, nil
}

// SetSessionMode is PUT /v1/projects/{pid}/sessions/{sid}/mode (and /mode for the default session).
func (s *Service) SetSessionMode(ctx context.Context, pid, sid, modeID string, confirmed, isRemote bool) (orchestrator.SessionView, orchestrator.SessionModesReport, error) {
	db, err := s.db(ctx, pid)
	if err != nil {
		return orchestrator.SessionView{}, orchestrator.SessionModesReport{}, err
	}
	if sid, err = s.mainSessionID(ctx, db, sid); err != nil {
		return orchestrator.SessionView{}, orchestrator.SessionModesReport{}, err
	}
	ctrl, ok := s.turns.(sessionModesController)
	if !ok {
		return orchestrator.SessionView{}, orchestrator.SessionModesReport{}, of(KindInvalid, usererr.Generic("invalid_request", "session modes unavailable"))
	}
	v, rep, err := ctrl.SetSessionMode(ctx, pid, sid, modeID, confirmed, isRemote)
	var se *orchestrator.SessionError
	if errors.As(err, &se) {
		return orchestrator.SessionView{}, orchestrator.SessionModesReport{}, sessionModeErr(se)
	}
	if err != nil {
		return orchestrator.SessionView{}, orchestrator.SessionModesReport{}, sessionErr(err)
	}
	return v, rep, nil
}

// ModeRequiresConfirmation reports Bypass and every mode based on it. Without a
// controller that can tell, every mode counts (fail closed).
func (s *Service) ModeRequiresConfirmation(modeID string) bool {
	ctrl, ok := s.turns.(sessionModesController)
	return !ok || ctrl.ModeRequiresConfirmation(modeID)
}
