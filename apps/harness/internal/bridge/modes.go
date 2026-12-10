package bridge

import (
	"errors"
	"net/http"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func (s *Server) modeRoutes(mux *http.ServeMux) {
	// Local Mods CRUD & .zip export (local-only on mutations/export).
	mux.HandleFunc("GET /v1/modes", s.listLocalModes)
	mux.HandleFunc("POST /v1/modes", s.createLocalMode)
	mux.HandleFunc("PUT /v1/modes/{id}", s.updateLocalMode)
	mux.HandleFunc("DELETE /v1/modes/{id}", s.deleteLocalMode)
	mux.HandleFunc("GET /v1/modes/{id}/export", s.exportLocalMode)

	// Per-session modes (default session and explicit session).
	mux.HandleFunc("GET /v1/projects/{pid}/modes", s.getSessionModes)
	mux.HandleFunc("PUT /v1/projects/{pid}/mode", s.putSessionMode)
	mux.HandleFunc("GET /v1/projects/{pid}/sessions/{sid}/modes", s.getSessionModes)
	mux.HandleFunc("PUT /v1/projects/{pid}/sessions/{sid}/mode", s.putSessionMode)
}

func (s *Server) listLocalModes(w http.ResponseWriter, _ *http.Request) {
	local := []modes.LocalMod{}
	if s.modesStore != nil {
		local = s.modesStore.List()
	}
	pluginModes := []modes.PluginMod{}
	if s.extMgr != nil {
		if list := s.extMgr.ActiveModes(); list != nil {
			pluginModes = list
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"modes":       local,
		"pluginModes": pluginModes,
	})
}

func (s *Server) createLocalMode(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "modes") {
		return
	}
	if s.modesStore == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.Generic("unavailable", "modes store is not enabled"))
		return
	}
	var spec modes.ModeSpec
	if !decode(w, r, &spec) {
		return
	}
	rec, err := s.modesStore.Create(spec)
	if err != nil {
		writeModesErr(w, err)
		return
	}
	s.emitModesUpdated(rec.ID, "created")
	writeJSON(w, http.StatusCreated, map[string]any{"mode": rec})
}

func (s *Server) updateLocalMode(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "modes") {
		return
	}
	if s.modesStore == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.Generic("unavailable", "modes store is not enabled"))
		return
	}
	var spec modes.ModeSpec
	if !decode(w, r, &spec) {
		return
	}
	rec, err := s.modesStore.Update(r.PathValue("id"), spec)
	if err != nil {
		writeModesErr(w, err)
		return
	}
	s.emitModesUpdated(rec.ID, "updated")
	writeJSON(w, http.StatusOK, map[string]any{"mode": rec})
}

func (s *Server) deleteLocalMode(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "modes") {
		return
	}
	if s.modesStore == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.Generic("unavailable", "modes store is not enabled"))
		return
	}
	id := r.PathValue("id")
	if err := s.modesStore.Delete(id); err != nil {
		writeModesErr(w, err)
		return
	}
	s.emitModesUpdated(id, "deleted")
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) exportLocalMode(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "modes") {
		return
	}
	if s.modesStore == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.Generic("unavailable", "modes store is not enabled"))
		return
	}
	rec, err := s.modesStore.Get(r.PathValue("id"))
	if err != nil {
		writeModesErr(w, err)
		return
	}
	zipBytes, filename, err := modes.ExportZip(rec.ModeSpec)
	if err != nil {
		writeModesErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(zipBytes)
}

func (s *Server) getSessionModes(w http.ResponseWriter, r *http.Request) {
	rep, err := s.svc.SessionModes(r.Context(), r.PathValue("pid"), r.PathValue("sid"))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) putSessionMode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode      string `json:"mode"`
		Confirmed bool   `json:"confirmed"`
	}
	if !decode(w, r, &in) {
		return
	}
	if strings.TrimSpace(in.Mode) == "" {
		writeProblem(w, http.StatusBadRequest, usererr.Generic("invalid_request", "mode is required"))
		return
	}
	v, rep, err := s.svc.SetSessionMode(r.Context(), r.PathValue("pid"), r.PathValue("sid"), in.Mode, in.Confirmed, IsRemoteDevice(r.Context()))
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session":      v,
		"current_mode": rep.CurrentMode,
		"enforcement":  rep.Enforcement,
	})
}

func (s *Server) emitModesUpdated(id, reason string) {
	if s.eventBus == nil {
		return
	}
	s.eventBus.Publish(eventbus.Envelope{
		Type:   eventbus.TopicModesUpdated,
		Source: "harness",
		Payload: map[string]any{
			"id":     id,
			"reason": reason,
		},
	})
}

func writeModesErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, modes.ErrNotFound):
		writeProblem(w, http.StatusNotFound, usererr.NotFoundWhat("mode"))
	case errors.Is(err, modes.ErrConflict):
		writeProblem(w, http.StatusConflict, usererr.Generic("conflict", err.Error()))
	case errors.Is(err, modes.ErrInvalid):
		writeProblem(w, http.StatusBadRequest, usererr.Generic("invalid_request", err.Error()))
	default:
		writeProblem(w, http.StatusInternalServerError, usererr.Unexpected(err))
	}
}
