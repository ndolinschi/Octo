package bridge

import (
	"bufio"
	"compress/gzip"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

const gzipMinBytes = 1024

var gzipWriterPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
		return w
	},
}

var gzipRespPool = sync.Pool{
	New: func() any {
		return &gzipResponseWriter{}
	},
}

func (s *Server) gzip(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead ||
			isUpgradeRequest(r) ||
			r.Header.Get("Range") != "" ||
			!acceptsGzip(r.Header.Get("Accept-Encoding")) {
			next.ServeHTTP(w, r)
			return
		}
		gw := gzipRespPool.Get().(*gzipResponseWriter)
		gw.reset(w)
		completed := false
		defer func() {
			if completed {
				gw.finish()
			} else {
				gw.discard()
			}
			gw.reset(nil)
			gzipRespPool.Put(gw)
		}()
		next.ServeHTTP(gw, r)
		completed = true
	})
}

type gzipResponseWriter struct {
	w        http.ResponseWriter
	gz       *gzip.Writer
	status   int
	decided  bool
	compress bool
	hijacked bool
	n        int
	inline   [gzipMinBytes]byte
}

func (gw *gzipResponseWriter) reset(w http.ResponseWriter) {
	gw.w = w
	gw.gz = nil
	gw.status = 0
	gw.decided = false
	gw.compress = false
	gw.hijacked = false
	gw.n = 0
}

func (gw *gzipResponseWriter) Header() http.Header {
	return gw.w.Header()
}

func (gw *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return gw.w
}

func (gw *gzipResponseWriter) WriteHeader(code int) {
	if code >= 100 && code < 200 {
		gw.w.WriteHeader(code)
		return
	}
	if gw.decided || gw.status != 0 {
		return
	}
	gw.status = code
	if code == http.StatusNoContent ||
		code == http.StatusNotModified ||
		gw.shouldBypassHeaders() ||
		gw.knownTinyContentLength() {
		gw.commitPassthrough()
	}
}

func (gw *gzipResponseWriter) Write(p []byte) (int, error) {
	if gw.decided {
		if gw.compress {
			return gw.gz.Write(p)
		}
		return gw.w.Write(p)
	}
	if gw.status == 0 {
		gw.status = http.StatusOK
		if gw.shouldBypassHeaders() || gw.knownTinyContentLength() {
			gw.commitPassthrough()
			return gw.w.Write(p)
		}
	}
	if len(p) == 0 {
		return 0, nil
	}
	if gw.n+len(p) < gzipMinBytes {
		copy(gw.inline[gw.n:], p)
		gw.n += len(p)
		return len(p), nil
	}
	h := gw.w.Header()
	if h.Get("Content-Type") == "" {
		var sample [512]byte
		k := copy(sample[:], gw.inline[:gw.n])
		if k < len(sample) {
			k += copy(sample[k:], p)
		}
		ct := http.DetectContentType(sample[:k])
		h.Set("Content-Type", ct)
		if isBypassContentType(ct) {
			gw.commitPassthrough()
			return gw.w.Write(p)
		}
	}
	if err := gw.commitGzip(); err != nil {
		return 0, err
	}
	return gw.gz.Write(p)
}

func (gw *gzipResponseWriter) Flush() {
	if !gw.decided {
		gw.commitPassthrough()
	} else if gw.compress && gw.gz != nil {
		if err := gw.gz.Flush(); err != nil {
			slog.Debug("gzip flush", "err", err)
		}
	}
	if f, ok := gw.w.(http.Flusher); ok {
		f.Flush()
	}
}

func (gw *gzipResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := gw.w.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	gw.decided = true
	gw.compress = false
	gw.hijacked = true
	return hj.Hijack()
}

func (gw *gzipResponseWriter) commitPassthrough() {
	gw.decided = true
	gw.compress = false
	if gw.status != 0 {
		gw.w.WriteHeader(gw.status)
	}
	if gw.n > 0 {
		_, _ = gw.w.Write(gw.inline[:gw.n])
		gw.n = 0
	}
}

func (gw *gzipResponseWriter) commitGzip() error {
	gw.decided = true
	gw.compress = true
	h := gw.w.Header()
	h.Del("Content-Length")
	h.Set("Content-Encoding", "gzip")
	addVary(h, "Accept-Encoding")
	if gw.status != 0 {
		gw.w.WriteHeader(gw.status)
	}
	gz := gzipWriterPool.Get().(*gzip.Writer)
	gz.Reset(gw.w)
	gw.gz = gz
	if gw.n > 0 {
		_, err := gz.Write(gw.inline[:gw.n])
		gw.n = 0
		if err != nil {
			return err
		}
	}
	return nil
}

func (gw *gzipResponseWriter) finish() {
	if gw.hijacked {
		return
	}
	if !gw.decided {
		gw.commitPassthrough()
		return
	}
	if gw.compress && gw.gz != nil {
		if err := gw.gz.Close(); err != nil {
			slog.Debug("gzip close", "err", err)
		}
		gw.gz.Reset(io.Discard)
		gzipWriterPool.Put(gw.gz)
		gw.gz = nil
	}
}

func (gw *gzipResponseWriter) discard() {
	if gw.gz != nil {
		gw.gz.Reset(io.Discard)
		gzipWriterPool.Put(gw.gz)
		gw.gz = nil
	}
}

func (gw *gzipResponseWriter) shouldBypassHeaders() bool {
	h := gw.w.Header()
	if h.Get("Content-Encoding") != "" {
		return true
	}
	return isBypassContentType(h.Get("Content-Type"))
}

func (gw *gzipResponseWriter) knownTinyContentLength() bool {
	cl := gw.w.Header().Get("Content-Length")
	if cl == "" {
		return false
	}
	n, err := strconv.ParseInt(cl, 10, 64)
	return err == nil && n < gzipMinBytes
}

func isBypassContentType(ct string) bool {
	if ct == "" {
		return false
	}
	mediaType, _, _ := strings.Cut(ct, ";")
	mediaType = strings.TrimSpace(mediaType)
	if mediaType == "" {
		return false
	}
	if len(mediaType) >= 6 && (strings.EqualFold(mediaType[:6], "image/") ||
		strings.EqualFold(mediaType[:6], "video/") ||
		strings.EqualFold(mediaType[:6], "audio/")) {
		return true
	}
	return strings.EqualFold(mediaType, "text/event-stream") ||
		strings.EqualFold(mediaType, "application/octet-stream") ||
		strings.EqualFold(mediaType, "application/gzip") ||
		strings.EqualFold(mediaType, "application/x-gzip") ||
		strings.EqualFold(mediaType, "application/zip") ||
		strings.EqualFold(mediaType, "application/zstd")
}

func isUpgradeRequest(r *http.Request) bool {
	if r.Header.Get("Upgrade") != "" {
		return true
	}
	return headerHasToken(r.Header.Get("Connection"), "upgrade")
}

func headerHasToken(hdr, token string) bool {
	for _, part := range strings.Split(hdr, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func acceptsGzip(hdr string) bool {
	if hdr == "" {
		return false
	}
	for _, part := range strings.Split(hdr, ",") {
		name, params, hasParams := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if !hasParams {
			return true
		}
		rejected := false
		for _, p := range strings.Split(params, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
			if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
				if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
					rejected = true
					break
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func addVary(h http.Header, token string) {
	for _, v := range h.Values("Vary") {
		for _, part := range strings.Split(v, ",") {
			p := strings.TrimSpace(part)
			if p == "*" || strings.EqualFold(p, token) {
				return
			}
		}
	}
	h.Add("Vary", token)
}
