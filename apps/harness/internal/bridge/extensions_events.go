package bridge

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// defaultExtensionEventTopics subscribes to all plugin, session, mode, and
// turn/tool lifecycle topics while excluding per-token harness.stream.chunk
// deltas (which already flow on /v1/projects/{pid}/events) unless explicitly
// requested via ?topics=.
var defaultExtensionEventTopics = []string{
	"plugin.*",
	"session.*",
	"modes.*",
	"ext.*",
	eventbus.TopicTurnStarted,
	eventbus.TopicToolExecuted,
	eventbus.TopicToolBlocked,
	eventbus.TopicTurnCompleted,
}

func parseExtensionEventTopics(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return defaultExtensionEventTopics
	}
	var topics []string
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p != "" && eventbus.ValidTopicPattern(p) {
			topics = append(topics, p)
		}
	}
	if len(topics) == 0 {
		return defaultExtensionEventTopics
	}
	return topics
}

func (s *Server) callExtensionRPC(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		if writeMaxBytesErr(w, err) {
			return
		}
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionRPCFailed(err.Error()))
		return
	}
	var params json.RawMessage
	if trimmed := bytes.TrimSpace(body); len(trimmed) > 0 {
		var env struct {
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(trimmed, &env); err != nil {
			writeProblem(w, http.StatusBadRequest, usererr.ExtensionRPCFailed("invalid JSON RPC request body"))
			return
		}
		params = env.Params
	}
	resRaw, err := s.extMgr.CallRPC(r.Context(), r.PathValue("id"), r.PathValue("method"), params)
	if err != nil {
		writeExtensionsErr(w, err, true)
		return
	}
	var result any
	if len(bytes.TrimSpace(resRaw)) > 0 {
		result = json.RawMessage(resRaw)
	}
	writeJSON(w, http.StatusOK, map[string]any{"result": result})
}

func (s *Server) emitExtensionEvent(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	var in struct {
		Type          string `json:"type"`
		ProjectID     string `json:"projectId"`
		SessionID     string `json:"sessionId"`
		CorrelationID string `json:"correlationId"`
		Payload       any    `json:"payload"`
	}
	if !decode(w, r, &in) {
		return
	}
	env, err := s.extMgr.EmitPluginEvent(r.PathValue("id"), eventbus.Envelope{
		Type:          in.Type,
		ProjectID:     in.ProjectID,
		SessionID:     in.SessionID,
		CorrelationID: in.CorrelationID,
		Payload:       in.Payload,
	})
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"event": env})
}

func (s *Server) extensionEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeProblem(w, http.StatusInternalServerError, usererr.Generic("internal", "streaming unsupported"))
		return
	}
	if s.eventBus == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.ExtensionDisabled("event bus unavailable"))
		return
	}
	topics := parseExtensionEventTopics(r.URL.Query().Get("topics"))
	ch, sub := s.eventBus.SubscribeChan("sse:"+projectstore.NewID("ext"), topics, eventbus.DefaultBuffer)
	defer sub.Unsubscribe()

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
			if err := writeBusSSEEvent(bw, ev); err != nil {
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
					if err := writeBusSSEEvent(bw, next); err != nil {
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

func writeBusSSEEvent(bw interface {
	WriteString(string) (int, error)
	Write([]byte) (int, error)
}, ev eventbus.Envelope) error {
	data, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	if _, err := bw.WriteString("id: "); err != nil {
		return err
	}
	if _, err := bw.WriteString(strconv.FormatInt(ev.Seq, 10)); err != nil {
		return err
	}
	if _, err := bw.WriteString("\nevent: bus.event\ndata: "); err != nil {
		return err
	}
	if _, err := bw.Write(data); err != nil {
		return err
	}
	_, err = bw.WriteString("\n\n")
	return err
}
