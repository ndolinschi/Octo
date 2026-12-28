package bridge

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// WithBots mounts the Bots HTTP, SSE, and webhook routes on the bridge.
// Without it those routes answer 404 "no such route".
func WithBots(svc *bots.Service) Option { return func(s *Server) { s.bots = svc } }

func (s *Server) botRoutes(mux *http.ServeMux) {
	if s.bots == nil {
		return
	}
	mux.HandleFunc("GET /v1/bots", s.listBots)
	mux.HandleFunc("POST /v1/bots/bootstrap", s.bootstrapBots)
	mux.HandleFunc("PATCH /v1/bots/settings", s.updateBotsSettings)
	mux.HandleFunc("POST /v1/bots", s.createBot)
	mux.HandleFunc("GET /v1/bots/computer", s.getBotsComputer)
	mux.HandleFunc("POST /v1/bots/computer/wake", s.wakeBotsComputer)
	mux.HandleFunc("POST /v1/bots/computer/reset-temp", s.resetBotsComputerTemp)
	mux.HandleFunc("GET /v1/bots/events", s.botEvents)
	mux.HandleFunc("GET /v1/bots/{id}", s.getBot)
	mux.HandleFunc("PATCH /v1/bots/{id}", s.updateBot)
	mux.HandleFunc("DELETE /v1/bots/{id}", s.deleteBot)
	mux.HandleFunc("GET /v1/bots/{id}/thread", s.getBotThread)
	mux.HandleFunc("POST /v1/bots/{id}/messages", s.postBotMessage)
	mux.HandleFunc("POST /v1/bots/{id}/stop", s.stopBot)
	mux.HandleFunc("GET /v1/bots/{id}/routines", s.listBotRoutines)
	mux.HandleFunc("POST /v1/bots/{id}/routines", s.createBotRoutine)
	mux.HandleFunc("PATCH /v1/bots/{id}/routines/{rid}", s.updateBotRoutine)
	mux.HandleFunc("DELETE /v1/bots/{id}/routines/{rid}", s.deleteBotRoutine)
	mux.HandleFunc("POST /v1/bots/{id}/routines/{rid}/test", s.testBotRoutine)
	mux.HandleFunc("POST /v1/bots/{id}/routines/{rid}/rotate-webhook", s.rotateBotRoutineWebhook)
	mux.HandleFunc("GET /v1/bots/{id}/routines/{rid}/runs", s.listBotRoutineRuns)
	mux.HandleFunc("GET /v1/bots/{id}/library", s.listBotLibrary)
	mux.HandleFunc("POST /v1/bots/{id}/library", s.createBotLibraryItem)
	mux.HandleFunc("PATCH /v1/bots/{id}/library/{lid}", s.updateBotLibraryItem)
	mux.HandleFunc("DELETE /v1/bots/{id}/library/{lid}", s.deleteBotLibraryItem)
	mux.HandleFunc("GET /v1/bots/{id}/handoffs", s.listBotHandoffs)
	mux.HandleFunc("GET /v1/bot-skills", s.listBotSkills)
	mux.HandleFunc("POST /v1/bot-skills", s.createBotSkill)
	mux.HandleFunc("PATCH /v1/bot-skills/{sid}", s.updateBotSkill)
	mux.HandleFunc("DELETE /v1/bot-skills/{sid}", s.deleteBotSkill)
	mux.HandleFunc("POST /v1/webhooks/routines/{rid}", s.triggerRoutineWebhook)
}

func writeBotsErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, bots.ErrNotFound):
		writeProblem(w, http.StatusNotFound, usererr.BotNotFound(err.Error()))
	case errors.Is(err, bots.ErrBotRunning):
		writeProblem(w, http.StatusConflict, usererr.BotRunning(err.Error()))
	case errors.Is(err, bots.ErrBotDisabled):
		writeProblem(w, http.StatusConflict, usererr.BotDisabled(err.Error()))
	case errors.Is(err, bots.ErrDelegationDisabled):
		writeProblem(w, http.StatusConflict, usererr.DelegationDisabled(err.Error()))
	case errors.Is(err, scheduler.ErrRoutineDisabled):
		writeProblem(w, http.StatusConflict, usererr.RoutineDisabled(err.Error()))
	case errors.Is(err, bots.ErrConflict):
		writeProblem(w, http.StatusConflict, usererr.BotConflict(err.Error()))
	case errors.Is(err, scheduler.ErrUnauthorizedWebhook):
		w.Header().Set("WWW-Authenticate", `Bearer realm="octo-webhook"`)
		writeProblem(w, http.StatusUnauthorized, usererr.WebhookUnauthorized(err.Error()))
	case errors.Is(err, scheduler.ErrRateLimited):
		writeProblem(w, http.StatusTooManyRequests, usererr.BotRateLimited(err.Error()))
	case errors.Is(err, bots.ErrInvalid),
		errors.Is(err, scheduler.ErrInvalidTriggerKind),
		errors.Is(err, computer.ErrInvalidPath),
		errors.Is(err, computer.ErrInvalidSlug):
		writeProblem(w, http.StatusBadRequest, usererr.BotInvalidRequest(err.Error()))
	default:
		writeErr(w, err)
	}
}

func normalizeOverview(ov bots.BotsOverview) bots.BotsOverview {
	if ov.Bots == nil {
		ov.Bots = []bots.Bot{}
	}
	if ov.Templates == nil {
		ov.Templates = []bots.BotTemplate{}
	}
	return ov
}

func (s *Server) listBots(w http.ResponseWriter, r *http.Request) {
	ov, err := s.bots.Overview(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, normalizeOverview(ov))
}

func (s *Server) bootstrapBots(w http.ResponseWriter, r *http.Request) {
	ov, err := s.bots.Bootstrap(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, normalizeOverview(ov))
}

func (s *Server) updateBotsSettings(w http.ResponseWriter, r *http.Request) {
	var in bots.UpdateSettingsInput
	if !decode(w, r, &in) {
		return
	}
	settings, err := s.bots.UpdateSettings(r.Context(), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": settings})
}

func (s *Server) createBot(w http.ResponseWriter, r *http.Request) {
	var in bots.CreateBotInput
	if !decode(w, r, &in) {
		return
	}
	bot, err := s.bots.CreateBot(r.Context(), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"bot": bot})
}

func (s *Server) getBot(w http.ResponseWriter, r *http.Request) {
	detail, err := s.bots.GetBotDetail(r.Context(), r.PathValue("id"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if detail.Routines == nil {
		detail.Routines = []bots.BotRoutine{}
	}
	if detail.Handoffs == nil {
		detail.Handoffs = []bots.BotHandoff{}
	}
	if detail.LibraryRecent == nil {
		detail.LibraryRecent = []bots.BotLibraryItem{}
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) updateBot(w http.ResponseWriter, r *http.Request) {
	var in bots.UpdateBotInput
	if !decode(w, r, &in) {
		return
	}
	bot, err := s.bots.UpdateBot(r.Context(), r.PathValue("id"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (s *Server) deleteBot(w http.ResponseWriter, r *http.Request) {
	if err := s.bots.DeleteBot(r.Context(), r.PathValue("id")); err != nil {
		writeBotsErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getBotThread(w http.ResponseWriter, r *http.Request) {
	thread, err := s.bots.GetBotThread(r.Context(), r.PathValue("id"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	thread.Approvals = approvalsFor(r.Context(), thread.Approvals)
	writeJSON(w, http.StatusOK, thread)
}

func (s *Server) postBotMessage(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text        string   `json:"text"`
		Mode        string   `json:"mode"`
		Attachments []string `json:"attachments"`
	}
	if !decode(w, r, &in) {
		return
	}
	res, err := s.bots.SendMessage(r.Context(), r.PathValue("id"), in.Text, in.Mode, in.Attachments)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, res)
}

func (s *Server) stopBot(w http.ResponseWriter, r *http.Request) {
	bot, err := s.bots.StopBot(r.Context(), r.PathValue("id"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (s *Server) listBotRoutines(w http.ResponseWriter, r *http.Request) {
	routines, err := s.bots.ListRoutines(r.Context(), r.PathValue("id"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if routines == nil {
		routines = []bots.BotRoutine{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"routines": routines})
}

func (s *Server) createBotRoutine(w http.ResponseWriter, r *http.Request) {
	var in bots.CreateRoutineInput
	if !decode(w, r, &in) {
		return
	}
	out, err := s.bots.CreateRoutine(r.Context(), r.PathValue("id"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) updateBotRoutine(w http.ResponseWriter, r *http.Request) {
	var in bots.UpdateRoutineInput
	if !decode(w, r, &in) {
		return
	}
	// Paired remote devices may only toggle a routine's enabled flag; schedule and instruction edits stay local-only.
	if !s.localRequest(r) {
		if in.Enabled == nil ||
			in.Name != nil || in.Instruction != nil || in.SkillID != nil || in.TriggerKind != nil ||
			in.CronExpr != nil || in.Timezone != nil || in.ScheduleSummary != nil ||
			in.EventFilter != nil || in.NotifyOn != nil || in.LastRunAt != nil ||
			in.NextRunAt != nil || in.LastStatus != nil {
			writeProblem(w, http.StatusForbidden, usererr.BotRemoteForbidden("remote devices may only toggle routine enabled"))
			return
		}
	}
	routine, err := s.bots.UpdateRoutine(r.Context(), r.PathValue("id"), r.PathValue("rid"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"routine": routine})
}

func (s *Server) deleteBotRoutine(w http.ResponseWriter, r *http.Request) {
	if err := s.bots.DeleteRoutine(r.Context(), r.PathValue("id"), r.PathValue("rid")); err != nil {
		writeBotsErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) testBotRoutine(w http.ResponseWriter, r *http.Request) {
	run, err := s.bots.TestRoutine(r.Context(), r.PathValue("id"), r.PathValue("rid"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"run": run})
}

func (s *Server) rotateBotRoutineWebhook(w http.ResponseWriter, r *http.Request) {
	out, err := s.bots.RotateRoutineWebhook(r.Context(), r.PathValue("id"), r.PathValue("rid"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) listBotRoutineRuns(w http.ResponseWriter, r *http.Request) {
	runs, err := s.bots.ListRoutineRuns(r.Context(), r.PathValue("id"), r.PathValue("rid"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if runs == nil {
		runs = []bots.BotRoutineRun{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": runs})
}

func (s *Server) listBotLibrary(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	filter := bots.LibraryFilter{
		Query: q.Get("q"),
	}
	if rawKind := strings.TrimSpace(q.Get("kind")); rawKind != "" {
		k := bots.LibraryKind(rawKind)
		if !k.Valid() {
			writeProblem(w, http.StatusBadRequest, usererr.BotInvalidRequest("invalid library kind: "+rawKind))
			return
		}
		filter.Kind = k
	}
	if rawPinned := strings.TrimSpace(q.Get("pinned")); rawPinned != "" {
		v, err := strconv.ParseBool(rawPinned)
		if err != nil {
			writeProblem(w, http.StatusBadRequest, usererr.BotInvalidRequest("pinned must be a boolean"))
			return
		}
		filter.Pinned = &v
	}
	if rawLimit := strings.TrimSpace(q.Get("limit")); rawLimit != "" {
		n, err := strconv.Atoi(rawLimit)
		if err != nil || n < 1 {
			writeProblem(w, http.StatusBadRequest, usererr.BotInvalidRequest("limit must be a positive integer"))
			return
		}
		filter.Limit = n
	}
	items, err := s.bots.ListLibrary(r.Context(), r.PathValue("id"), filter)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if items == nil {
		items = []bots.BotLibraryItem{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) createBotLibraryItem(w http.ResponseWriter, r *http.Request) {
	var in bots.CreateLibraryItemInput
	if !decode(w, r, &in) {
		return
	}
	item, err := s.bots.CreateLibraryItem(r.Context(), r.PathValue("id"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"item": item})
}

func (s *Server) updateBotLibraryItem(w http.ResponseWriter, r *http.Request) {
	var in bots.UpdateLibraryItemInput
	if !decode(w, r, &in) {
		return
	}
	item, err := s.bots.UpdateLibraryItem(r.Context(), r.PathValue("id"), r.PathValue("lid"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": item})
}

func (s *Server) deleteBotLibraryItem(w http.ResponseWriter, r *http.Request) {
	if err := s.bots.DeleteLibraryItem(r.Context(), r.PathValue("id"), r.PathValue("lid")); err != nil {
		writeBotsErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) listBotHandoffs(w http.ResponseWriter, r *http.Request) {
	handoffs, err := s.bots.ListHandoffs(r.Context(), r.PathValue("id"))
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if handoffs == nil {
		handoffs = []bots.BotHandoff{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"handoffs": handoffs})
}

func (s *Server) listBotSkills(w http.ResponseWriter, r *http.Request) {
	skills, err := s.bots.ListSkills(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	if skills == nil {
		skills = []bots.BotSkill{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": skills})
}

func (s *Server) createBotSkill(w http.ResponseWriter, r *http.Request) {
	var in bots.CreateSkillInput
	if !decode(w, r, &in) {
		return
	}
	skill, err := s.bots.CreateSkill(r.Context(), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"skill": skill})
}

func (s *Server) updateBotSkill(w http.ResponseWriter, r *http.Request) {
	var in bots.UpdateSkillInput
	if !decode(w, r, &in) {
		return
	}
	skill, err := s.bots.UpdateSkill(r.Context(), r.PathValue("sid"), in)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"skill": skill})
}

func (s *Server) deleteBotSkill(w http.ResponseWriter, r *http.Request) {
	if err := s.bots.DeleteSkill(r.Context(), r.PathValue("sid")); err != nil {
		writeBotsErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getBotsComputer(w http.ResponseWriter, r *http.Request) {
	status, err := s.bots.GetComputerStatus(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"computer": status})
}

func (s *Server) wakeBotsComputer(w http.ResponseWriter, r *http.Request) {
	status, err := s.bots.WakeComputer(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"computer": status})
}

func (s *Server) resetBotsComputerTemp(w http.ResponseWriter, r *http.Request) {
	status, err := s.bots.ResetComputerTemp(r.Context())
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"computer": status})
}

func (s *Server) botEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeProblem(w, http.StatusInternalServerError, usererr.Generic("internal", "streaming unsupported"))
		return
	}
	ch, cancel := s.bots.Subscribe()
	defer cancel()

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")

	bw := acquireSSEWriter(w)
	defer releaseSSEWriter(bw)
	if _, err := bw.WriteString("retry: 1000\n: connected\n\n"); err != nil {
		return
	}
	if err := bw.Flush(); err != nil {
		return
	}
	flusher.Flush()

	writeBotEv := func(ev bots.BotEvent) error {
		if _, err := bw.WriteString("id: "); err != nil {
			return err
		}
		if _, err := bw.WriteString(strconv.FormatInt(ev.Seq, 10)); err != nil {
			return err
		}
		if _, err := bw.WriteString("\nevent: "); err != nil {
			return err
		}
		if _, err := bw.WriteString(ev.Type); err != nil {
			return err
		}
		if _, err := bw.WriteString("\ndata: "); err != nil {
			return err
		}
		if _, err := bw.Write(ev.Data); err != nil {
			return err
		}
		_, err := bw.WriteString("\n\n")
		return err
	}

	ping := s.ping
	if ping <= 0 {
		ping = pingInterval
	}
	ticker := time.NewTicker(ping)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			if err := writeBotEv(ev); err != nil {
				return
			}
			closed := false
		drain:
			for drained := 1; drained < sseMaxBatch; drained++ {
				select {
				case next, ok := <-ch:
					if !ok {
						closed = true
						break drain
					}
					if err := writeBotEv(next); err != nil {
						return
					}
				default:
					break drain
				}
			}
			if err := bw.Flush(); err != nil {
				return
			}
			flusher.Flush()
			if closed {
				return
			}
		case <-ticker.C:
			if _, err := bw.WriteString("event: heartbeat\ndata: {}\n\n"); err != nil {
				return
			}
			if err := bw.Flush(); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (s *Server) triggerRoutineWebhook(w http.ResponseWriter, r *http.Request) {
	var token string
	if h := r.Header.Get("Authorization"); h != "" {
		if scheme, tok, ok := strings.Cut(h, " "); ok && strings.EqualFold(scheme, "Bearer") {
			token = strings.TrimSpace(tok)
		}
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeProblem(w, http.StatusRequestEntityTooLarge, usererr.RequestTooLarge(tooBig.Limit))
			return
		}
		writeProblem(w, http.StatusBadRequest, usererr.BotInvalidRequest("read webhook body: "+err.Error()))
		return
	}
	run, err := s.bots.TriggerWebhook(r.Context(), r.PathValue("rid"), token, body)
	if err != nil {
		writeBotsErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"run": run})
}
