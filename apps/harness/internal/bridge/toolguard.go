package bridge

import (
	"net/http"
	"strconv"

	"github.com/ndolinschi/Octo/apps/harness/internal/toolguard"
)

func (s *Server) toolGuardRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/tool-guard/blocked", s.listToolGuardBlocked)
}

func (s *Server) listToolGuardBlocked(w http.ResponseWriter, r *http.Request) {
	if s.toolGuard == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "tool guard unavailable"})
		return
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	projectID := q.Get("projectId")
	sessionID := q.Get("sessionId")
	items, total := s.toolGuard.List(projectID, sessionID, limit)
	if items == nil {
		items = []toolguard.Call{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": total})
}
