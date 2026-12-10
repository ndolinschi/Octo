package bridge

import (
	"bufio"
	"bytes"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/mcp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func (s *Server) httpMiddleware(next http.Handler) http.Handler {
	if s.middleware == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if shouldBypassHTTPMiddleware(r) {
			next.ServeHTTP(w, r)
			return
		}
		hasReq := s.middleware.HasHooks(middleware.HookHTTPRequest)
		hasResp := s.middleware.HasHooks(middleware.HookHTTPResponse)
		if !hasReq && !hasResp {
			next.ServeHTTP(w, r)
			return
		}

		if hasReq {
			bodyStr, captured := captureRequestBody(r)
			reqIn := middleware.HTTPRequestContext{
				Method:     r.Method,
				Path:       r.URL.Path,
				Query:      scrubQuery(r.URL),
				Headers:    scrubHeaders(r.Header),
				Body:       bodyStr,
				RemoteAddr: r.RemoteAddr,
				IsRemote:   IsRemoteDevice(r.Context()),
			}
			reqOut, res, err := s.middleware.RunHTTPRequest(r.Context(), reqIn)
			if err != nil || res.Action == middleware.ActionAbort {
				reason := res.Reason
				if reason == "" && err != nil {
					reason = err.Error()
				}
				if reason == "" {
					reason = "blocked by middleware"
				}
				writeProblem(w, http.StatusForbidden, usererr.ExtensionMiddlewareAborted(reason))
				return
			}
			if res.Action == middleware.ActionShortCircuit {
				writeShortCircuitResponse(w, res.Response)
				return
			}
			applyRequestMutations(r, reqOut, bodyStr, captured)
		}

		if !hasResp {
			next.ServeHTTP(w, r)
			return
		}

		cw := &respCaptureWriter{w: w, maxBytes: maxBody}
		next.ServeHTTP(cw, r)
		if cw.passthrough || cw.hijacked {
			return
		}
		status := cw.status
		if status == 0 {
			status = http.StatusOK
		}
		origBody := cw.buf.String()
		if status == http.StatusNoContent || status == http.StatusNotModified || isBypassContentType(w.Header().Get("Content-Type")) {
			w.WriteHeader(status)
			if status != http.StatusNoContent && status != http.StatusNotModified && cw.buf.Len() > 0 {
				_, _ = w.Write(cw.buf.Bytes())
			}
			return
		}

		respIn := middleware.HTTPResponseContext{
			Method:     r.Method,
			Path:       r.URL.Path,
			StatusCode: status,
			Headers:    scrubHeaders(w.Header()),
			Body:       origBody,
		}
		respOut, res, err := s.middleware.RunHTTPResponse(r.Context(), respIn)
		if err != nil || res.Action == middleware.ActionAbort {
			reason := res.Reason
			if reason == "" && err != nil {
				reason = err.Error()
			}
			if reason == "" {
				reason = "blocked by middleware"
			}
			w.Header().Del("Content-Length")
			writeProblem(w, http.StatusBadGateway, usererr.ExtensionMiddlewareAborted(reason))
			return
		}
		finalStatus := status
		if respOut.StatusCode > 0 {
			finalStatus = respOut.StatusCode
		}
		applyResponseHeaders(w.Header(), respOut.Headers, respOut.Body != origBody)
		w.WriteHeader(finalStatus)
		if finalStatus != http.StatusNoContent && finalStatus != http.StatusNotModified && len(respOut.Body) > 0 {
			_, _ = w.Write([]byte(respOut.Body))
		}
	})
}

func shouldBypassHTTPMiddleware(r *http.Request) bool {
	p := r.URL.Path
	if p != "" {
		p = path.Clean(p)
	}
	if p == "/health" ||
		p == "/v1/extensions" || strings.HasPrefix(p, "/v1/extensions/") ||
		p == "/v1/settings" || strings.HasPrefix(p, "/v1/settings/") ||
		p == "/v1/remote" || strings.HasPrefix(p, "/v1/remote/") ||
		p == "/v1/webhooks" || strings.HasPrefix(p, "/v1/webhooks/") ||
		p == strings.TrimSuffix(mcp.PathPrefix, "/") || strings.HasPrefix(p, mcp.PathPrefix) ||
		isProjectSecretOrInputPath(p) {
		return true
	}
	if isUpgradeRequest(r) {
		return true
	}
	if r.Method == http.MethodGet && sseRoute.MatchString(p) {
		return true
	}
	return false
}

func isProjectSecretOrInputPath(p string) bool {
	rest, ok := strings.CutPrefix(p, "/v1/projects/")
	if !ok {
		return false
	}
	pid, sub, ok := strings.Cut(rest, "/")
	if !ok || pid == "" {
		return false
	}
	return sub == "secrets" || strings.HasPrefix(sub, "secrets/") ||
		sub == "inputs" || strings.HasPrefix(sub, "inputs/")
}

func captureRequestBody(r *http.Request) (string, bool) {
	if r.Body == nil || r.Body == http.NoBody || !shouldInspectRequestBody(r.Header.Get("Content-Type"), r.ContentLength) {
		return "", false
	}
	orig := r.Body
	buf, err := io.ReadAll(io.LimitReader(orig, maxBody+1))
	if err != nil {
		r.Body = &joinedReadCloser{Reader: io.MultiReader(bytes.NewReader(buf), orig), Closer: orig}
		return "", false
	}
	if len(buf) > maxBody {
		r.Body = &joinedReadCloser{Reader: io.MultiReader(bytes.NewReader(buf), orig), Closer: orig}
		return "", false
	}
	_ = orig.Close()
	r.Body = io.NopCloser(bytes.NewReader(buf))
	return string(buf), true
}

func shouldInspectRequestBody(ct string, contentLen int64) bool {
	if contentLen > maxBody {
		return false
	}
	if ct == "" {
		return true
	}
	mt, _, _ := strings.Cut(ct, ";")
	mt = strings.ToLower(strings.TrimSpace(mt))
	if mt == "" {
		return true
	}
	if mt == "multipart/form-data" || isBypassContentType(mt) {
		return false
	}
	return true
}

func scrubHeaders(h http.Header) map[string]string {
	out := make(map[string]string, len(h))
	for k, vals := range h {
		if isSensitiveHeader(k) || len(vals) == 0 {
			continue
		}
		out[k] = strings.Join(vals, ", ")
	}
	return out
}

func scrubQuery(u *url.URL) string {
	if u == nil || u.RawQuery == "" {
		return ""
	}
	q := u.Query()
	if !q.Has("token") {
		return u.RawQuery
	}
	q.Del("token")
	return q.Encode()
}

func isSensitiveHeader(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "authorization", "cookie", "set-cookie", "x-octo-key":
		return true
	default:
		return false
	}
}

// applyRequestMutations applies non-routing request enrichments (body and safe
// headers). Method and URL path stay fixed after auth, remote-access gating,
// and middleware bypass checks so plugins cannot smuggle requests across routes.
func applyRequestMutations(r *http.Request, out middleware.HTTPRequestContext, origBody string, captured bool) {
	if captured && out.Body != origBody {
		r.Body = io.NopCloser(strings.NewReader(out.Body))
		r.ContentLength = int64(len(out.Body))
		r.Header.Del("Content-Length")
	}
	for k, v := range out.Headers {
		if isSensitiveHeader(k) || strings.EqualFold(k, "host") || strings.EqualFold(k, "content-length") || strings.EqualFold(k, "transfer-encoding") || strings.EqualFold(k, "origin") {
			continue
		}
		r.Header.Set(k, v)
	}
}

func applyResponseHeaders(dst http.Header, mutated map[string]string, bodyChanged bool) {
	if bodyChanged {
		dst.Del("Content-Length")
	}
	for k, v := range mutated {
		if isSensitiveHeader(k) || strings.EqualFold(k, "transfer-encoding") || strings.EqualFold(k, "content-length") {
			continue
		}
		dst.Set(k, v)
	}
}

func writeShortCircuitResponse(w http.ResponseWriter, resp *middleware.HTTPResponseResult) {
	status := http.StatusOK
	if resp == nil {
		w.WriteHeader(status)
		return
	}
	if resp.StatusCode > 0 {
		status = resp.StatusCode
	}
	for k, v := range resp.Headers {
		if isSensitiveHeader(k) || strings.EqualFold(k, "transfer-encoding") || strings.EqualFold(k, "content-length") {
			continue
		}
		w.Header().Set(k, v)
	}
	w.WriteHeader(status)
	if resp.Body != "" && status != http.StatusNoContent && status != http.StatusNotModified {
		_, _ = w.Write([]byte(resp.Body))
	}
}

type joinedReadCloser struct {
	io.Reader
	io.Closer
}

type respCaptureWriter struct {
	w           http.ResponseWriter
	maxBytes    int
	status      int
	buf         bytes.Buffer
	passthrough bool
	hijacked    bool
}

func (cw *respCaptureWriter) Header() http.Header {
	return cw.w.Header()
}

func (cw *respCaptureWriter) Unwrap() http.ResponseWriter {
	return cw.w
}

func (cw *respCaptureWriter) WriteHeader(code int) {
	if code >= 100 && code < 200 {
		cw.w.WriteHeader(code)
		return
	}
	if cw.passthrough {
		cw.w.WriteHeader(code)
		return
	}
	if cw.status != 0 {
		return
	}
	cw.status = code
	if code == http.StatusNoContent || code == http.StatusNotModified || isBypassContentType(cw.w.Header().Get("Content-Type")) {
		cw.commitPassthrough()
	}
}

func (cw *respCaptureWriter) Write(p []byte) (int, error) {
	if cw.passthrough {
		return cw.w.Write(p)
	}
	if cw.status == 0 {
		cw.status = http.StatusOK
	}
	if isBypassContentType(cw.w.Header().Get("Content-Type")) || cw.buf.Len()+len(p) > cw.maxBytes {
		cw.commitPassthrough()
		return cw.w.Write(p)
	}
	return cw.buf.Write(p)
}

func (cw *respCaptureWriter) Flush() {
	if !cw.passthrough {
		cw.commitPassthrough()
	}
	if f, ok := cw.w.(http.Flusher); ok {
		f.Flush()
	}
}

func (cw *respCaptureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := cw.w.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	cw.passthrough = true
	cw.hijacked = true
	return hj.Hijack()
}

func (cw *respCaptureWriter) commitPassthrough() {
	if cw.passthrough {
		return
	}
	cw.passthrough = true
	if cw.status != 0 {
		cw.w.WriteHeader(cw.status)
	}
	if cw.buf.Len() > 0 {
		_, _ = cw.w.Write(cw.buf.Bytes())
		cw.buf.Reset()
	}
}
