package bridge

import (
	"net/http"
	"strconv"

	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
)

func (s *Server) evidenceRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/evidence", s.listEvidence)
	mux.HandleFunc("GET /v1/evidence/verify", s.verifyEvidence)
}

func (s *Server) listEvidence(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "evidence") {
		return
	}
	if s.evidenceLog == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "evidence unavailable"})
		return
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	items, total, err := s.evidenceLog.Read(q.Get("projectId"), q.Get("sessionId"), limit)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if items == nil {
		items = []evidence.Record{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": total})
}

func (s *Server) verifyEvidence(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "evidence") {
		return
	}
	if s.evidenceLog == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "evidence unavailable"})
		return
	}
	rep, err := s.evidenceLog.Verify()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, rep)
}
