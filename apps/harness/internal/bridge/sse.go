package bridge

import (
	"bufio"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/events"
)

const (
	sseMaxBatch = 32
	sseBufSize  = 16 << 10
)

var sseWriterPool = sync.Pool{
	New: func() any {
		return bufio.NewWriterSize(nil, sseBufSize)
	},
}

func acquireSSEWriter(w http.ResponseWriter) *bufio.Writer {
	bw := sseWriterPool.Get().(*bufio.Writer)
	bw.Reset(w)
	return bw
}

func releaseSSEWriter(bw *bufio.Writer) {
	bw.Reset(nil)
	sseWriterPool.Put(bw)
}

func writeSSEEvent(bw *bufio.Writer, ev events.Event) error {
	var numBuf [20]byte
	if _, err := bw.WriteString("id: "); err != nil {
		return err
	}
	if _, err := bw.Write(strconv.AppendInt(numBuf[:0], ev.Seq, 10)); err != nil {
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

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "internal", "streaming unsupported")
		return
	}
	ch, cancel, err := s.svc.Subscribe(r.Context(), r.PathValue("pid"))
	if err != nil {
		writeErr(w, err)
		return
	}
	defer cancel()

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")

	bw := acquireSSEWriter(w)
	defer releaseSSEWriter(bw)

	// `retry`: after a dropped connection (the harness restarted) EventSource tries again in 1 s instead of its 3 s default.
	if _, err := bw.WriteString("retry: 1000\n: connected\n\n"); err != nil {
		return
	}
	if err := bw.Flush(); err != nil {
		return
	}
	flusher.Flush()

	ticker := time.NewTicker(s.ping)
	defer ticker.Stop()
	// A paired device's stream carries no lines of a secret file.
	view := func(ev events.Event) events.Event {
		if IsRemoteDevice(r.Context()) {
			ev.Data = DeviceEvent(ev.Type, ev.Data)
		}
		return ev
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			if err := writeSSEEvent(bw, view(ev)); err != nil {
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
					if err := writeSSEEvent(bw, view(next)); err != nil {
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
			// A named event, not a comment: EventSource hides comments from the page, and the UI treats a
			// stream that has been silent for several intervals as dead (half-open) and reopens it. No `id:`,
			// so the last event id stays the last real event's seq.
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
