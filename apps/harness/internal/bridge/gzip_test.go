package bridge_test

import (
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func gunzipBytes(t *testing.T, b []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(strings.NewReader(string(b)))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer r.Close()
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("gunzip ReadAll: %v", err)
	}
	return out
}

func TestGzipMiddlewareCompressesLargeJSONAndPreservesCORSVary(t *testing.T) {
	h := bridge.New(nil, nil, nil, bridge.WithProviders(makeBenchProviders()))

	req := httptest.NewRequest(http.MethodGet, "/v1/providers", nil)
	req.Header.Set("Accept-Encoding", "br, gzip;q=0.8")
	req.Header.Set("Origin", "http://localhost:1420")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if ce := rec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", ce)
	}
	if cl := rec.Header().Get("Content-Length"); cl != "" {
		t.Fatalf("Content-Length = %q, want stripped when compressing", cl)
	}
	vary := strings.Join(rec.Header().Values("Vary"), ", ")
	if !strings.Contains(vary, "Origin") || !strings.Contains(vary, "Accept-Encoding") {
		t.Fatalf("Vary = %q, want both Origin and Accept-Encoding", vary)
	}
	plain := gunzipBytes(t, rec.Body.Bytes())
	if !strings.Contains(string(plain), "prov-00") || len(plain) < 5000 {
		t.Fatalf("unexpected decompressed body len=%d", len(plain))
	}
}

func TestGzipMiddlewareAcceptEncodingNegotiation(t *testing.T) {
	h := bridge.New(nil, nil, nil, bridge.WithProviders(makeBenchProviders()))

	for _, ae := range []string{"", "br, deflate", "notgzip", "gzip;q=0", "gzip;q=0.000"} {
		req := httptest.NewRequest(http.MethodGet, "/v1/providers", nil)
		if ae != "" {
			req.Header.Set("Accept-Encoding", ae)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("ae=%q status=%d", ae, rec.Code)
		}
		if ce := rec.Header().Get("Content-Encoding"); ce != "" {
			t.Fatalf("ae=%q Content-Encoding=%q, want empty", ae, ce)
		}
	}
}

func TestGzipMiddlewareSafetyBypasses(t *testing.T) {
	largeBody := strings.Repeat("hello world payload line\n", 100) // ~2500 B

	h := bridge.New(nil, nil, nil,
		bridge.WithMount("/mount/tiny-multi", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"a":"` + strings.Repeat("x", 400) + `",`))
			_, _ = w.Write([]byte(`"b":"` + strings.Repeat("y", 400) + `"}`)) // < 1024 total
		})),
		bridge.WithMount("/mount/cross-threshold", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			w.Header().Set("Content-Length", "1200")
			_, _ = w.Write([]byte(strings.Repeat("a", 600)))
			_, _ = w.Write([]byte(strings.Repeat("b", 600))) // 1200 >= 1024
		})),
		bridge.WithMount("/mount/head", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Length", strconv.Itoa(len(largeBody)))
			w.WriteHeader(http.StatusOK)
		})),
		bridge.WithMount("/mount/204", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})),
		bridge.WithMount("/mount/304", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotModified)
		})),
		bridge.WithMount("/mount/pre-encoded", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Encoding", "br")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(largeBody))
		})),
		bridge.WithMount("/mount/png", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Content-Length", strconv.Itoa(len(largeBody)))
			_, _ = w.Write([]byte(largeBody))
		})),
		bridge.WithMount("/mount/octet", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write([]byte(largeBody))
		})),
		bridge.WithMount("/mount/sse", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			f, ok := w.(http.Flusher)
			if !ok {
				http.Error(w, "missing http.Flusher", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("retry: 1000\n: connected\n\n"))
			f.Flush()
			_, _ = w.Write([]byte("data: " + largeBody + "\n\n"))
			f.Flush()
		})),
		bridge.WithMount("/mount/rc", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rc := http.NewResponseController(w)
			if err := rc.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil && !errors.Is(err, http.ErrNotSupported) {
				http.Error(w, "unexpected SetWriteDeadline err: "+err.Error(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("flushed-early"))
			if err := rc.Flush(); err != nil {
				http.Error(w, "ResponseController.Flush: "+err.Error(), http.StatusInternalServerError)
				return
			}
		})),
		bridge.WithMount("/mount/panic-small", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"partial":true}`))
			panic("late-small-panic")
		})),
	)

	t.Run("tiny_health", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/health", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "" {
			t.Fatalf("health: code=%d ce=%q", rec.Code, rec.Header().Get("Content-Encoding"))
		}
		if !strings.Contains(rec.Body.String(), `"ok":true`) {
			t.Fatalf("health body=%q", rec.Body.String())
		}
	})

	t.Run("tiny_multi_write", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/mount/tiny-multi", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Header().Get("Content-Encoding") != "" || rec.Body.Len() < 800 || rec.Body.Len() >= 1024 {
			t.Fatalf("ce=%q len=%d", rec.Header().Get("Content-Encoding"), rec.Body.Len())
		}
	})

	t.Run("cross_threshold_multi_write", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/mount/cross-threshold", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Content-Length") != "" {
			t.Fatalf("ce=%q cl=%q", rec.Header().Get("Content-Encoding"), rec.Header().Get("Content-Length"))
		}
		got := string(gunzipBytes(t, rec.Body.Bytes()))
		if got != strings.Repeat("a", 600)+strings.Repeat("b", 600) {
			t.Fatalf("decompressed mismatch len=%d", len(got))
		}
	})

	for _, tc := range []struct {
		name, method, path, wantCE string
		wantStatus                 int
	}{
		{"head", http.MethodHead, "/mount/head", "", http.StatusOK},
		{"204", http.MethodGet, "/mount/204", "", http.StatusNoContent},
		{"304", http.MethodGet, "/mount/304", "", http.StatusNotModified},
		{"pre_encoded", http.MethodGet, "/mount/pre-encoded", "br", http.StatusOK},
		{"image_png", http.MethodGet, "/mount/png", "", http.StatusOK},
		{"octet_stream", http.MethodGet, "/mount/octet", "", http.StatusOK},
		{"sse", http.MethodGet, "/mount/sse", "", http.StatusOK},
		{"response_controller", http.MethodGet, "/mount/rc", "", http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Header.Set("Accept-Encoding", "gzip")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d (body=%s)", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if ce := rec.Header().Get("Content-Encoding"); ce != tc.wantCE {
				t.Fatalf("Content-Encoding=%q want %q", ce, tc.wantCE)
			}
			if tc.name == "image_png" && rec.Header().Get("Content-Length") != strconv.Itoa(len(largeBody)) {
				t.Fatalf("Content-Length stripped on bypassed image")
			}
			if tc.name == "sse" && (!rec.Flushed || !strings.HasPrefix(rec.Body.String(), "retry: 1000\n")) {
				t.Fatalf("sse flushed=%v body=%q", rec.Flushed, rec.Body.String())
			}
			if tc.name == "response_controller" && (!rec.Flushed || rec.Body.String() != "flushed-early") {
				t.Fatalf("rc flushed=%v body=%q", rec.Flushed, rec.Body.String())
			}
		})
	}

	t.Run("response_controller_over_real_server", func(t *testing.T) {
		srv := httptest.NewServer(h)
		defer srv.Close()
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/mount/rc", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || string(b) != "flushed-early" {
			t.Fatalf("real server rc: status=%d body=%q", resp.StatusCode, b)
		}
	})

	t.Run("panic_before_threshold_returns_clean_500", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/mount/panic-small", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("status=%d, want 500", rec.Code)
		}
		if rec.Header().Get("Content-Encoding") != "" {
			t.Fatalf("unexpected gzip encoding on panic 500")
		}
		if strings.Contains(rec.Body.String(), "partial") || !strings.Contains(rec.Body.String(), `"internal"`) {
			t.Fatalf("unexpected panic body: %q", rec.Body.String())
		}
	})
}

func TestGzipMiddlewareUpgradePreservesHijackerOverRealServer(t *testing.T) {
	h := bridge.New(nil, nil, nil,
		bridge.WithMount("/mount/ws", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, ok := w.(http.Flusher); !ok {
				t.Error("expected http.Flusher on upgrade")
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijacker", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhijacked-ok")
			_ = rw.Flush()
		})),
	)
	srv := httptest.NewServer(h)
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/mount/ws", nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Accept-Encoding", "gzip")

	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := req.Write(conn); err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(conn)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "101 Switching Protocols") || !strings.Contains(string(raw), "hijacked-ok") {
		t.Fatalf("unexpected hijack response: %q", raw)
	}
}

func TestSSEBurstPreservesEveryEventAndOrder(t *testing.T) {
	store, err := projectstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	db, err := store.Create(context.Background(), projectstore.NewProject{Name: "sse-burst"})
	if err != nil {
		t.Fatal(err)
	}
	pid := db.ID()
	hub := events.NewHub()
	svc := project.NewService(store, hub, nil, project.Defaults{
		Models:   config.DefaultModels(),
		MaxDepth: config.DefaultMaxDepth,
		Access:   projectstore.AccessFull,
	})
	srv := httptest.NewServer(bridge.New(svc, nil, nil))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/v1/projects/"+pid+"/events", nil)
	req.Header.Set("Accept-Encoding", "gzip") // verify SSE is never compressed!
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if ce := resp.Header.Get("Content-Encoding"); ce != "" {
		t.Fatalf("SSE Content-Encoding = %q, want empty", ce)
	}

	rd := bufio.NewReader(resp.Body)
	line, err := rd.ReadString('\n')
	if err != nil || line != "retry: 1000\n" {
		t.Fatalf("first line = %q, %v", line, err)
	}
	for {
		l, err := rd.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if l == "\n" {
			break
		}
	}

	const total = 100
	for i := range total {
		hub.Publish(pid, events.MessageDelta, map[string]any{"idx": i, "text": "tok"})
	}

	var prev int64
	for range total {
		var idLine, evLine, dataLine string
		for {
			l, err := rd.ReadString('\n')
			if err != nil {
				t.Fatalf("read event after seq %d: %v", prev, err)
			}
			switch {
			case strings.HasPrefix(l, "id: "):
				idLine = strings.TrimSpace(strings.TrimPrefix(l, "id: "))
			case strings.HasPrefix(l, "event: "):
				evLine = strings.TrimSpace(strings.TrimPrefix(l, "event: "))
			case strings.HasPrefix(l, "data: "):
				dataLine = strings.TrimSpace(strings.TrimPrefix(l, "data: "))
			case l == "\n":
				goto checkEvent
			}
		}
	checkEvent:
		seq, err := strconv.ParseInt(idLine, 10, 64)
		if err != nil || seq != prev+1 || evLine != events.MessageDelta || !strings.Contains(dataLine, `"text":"tok"`) {
			t.Fatalf("bad event seq=%q prev=%d ev=%q data=%q err=%v", idLine, prev, evLine, dataLine, err)
		}
		prev = seq
	}
}

func TestWriteJSONErrorHandling(t *testing.T) {
	h := bridge.New(nil, nil, nil, bridge.WithDiagnostics(func() any {
		return map[string]any{"bad": math.NaN()}
	}))
	req := httptest.NewRequest(http.MethodGet, "/v1/diagnostics", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"internal"`) {
		t.Fatalf("body = %q, want internal error JSON", rec.Body.String())
	}
}

func TestNewAPICompressesLargeJSON(t *testing.T) {
	h := bridge.NewAPI(nil, nil, nil, bridge.WithProviders(makeBenchProviders()))
	req := httptest.NewRequest(http.MethodGet, "/v1/providers", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("NewAPI status=%d ce=%q", rec.Code, rec.Header().Get("Content-Encoding"))
	}
	plain := gunzipBytes(t, rec.Body.Bytes())
	if !strings.Contains(string(plain), "prov-00") {
		t.Fatalf("NewAPI decompressed missing data")
	}
}
