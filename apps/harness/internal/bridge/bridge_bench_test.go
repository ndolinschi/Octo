package bridge_test

import (
	"bufio"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/providers"
)

type benchProviders struct {
	resp providers.Response
}

func (p benchProviders) Snapshot() providers.Response { return p.resp }

func makeBenchProviders() benchProviders {
	list := make([]providers.Provider, 24)
	for i := range list {
		models := make([]providers.Model, 12)
		for j := range models {
			id := fmt.Sprintf("provider-%02d/model-variant-%02d-20261201", i, j)
			models[j] = providers.Model{
				ID:     id,
				Label:  id,
				Source: "probe",
			}
		}
		list[i] = providers.Provider{
			ID:           fmt.Sprintf("prov-%02d", i),
			Kind:         "agent",
			Label:        fmt.Sprintf("Provider Number %02d", i),
			State:        "ready",
			Models:       models,
			DefaultModel: models[0].ID,
			LoginHint:    "Configured via environment and ready to serve streaming agent turns.",
		}
	}
	return benchProviders{resp: providers.Response{Providers: list}}
}

func BenchmarkBridgeGzipJSON(b *testing.B) {
	h := bridge.New(nil, nil, nil, bridge.WithProviders(makeBenchProviders()))

	b.Run("large_with_gzip_header", func(b *testing.B) {
		var lastBody []byte
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/v1/providers", nil)
			req.Header.Set("Accept-Encoding", "gzip")
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "gzip" || rec.Body.Len() == 0 {
				b.Fatalf("status=%d ce=%q len=%d", rec.Code, rec.Header().Get("Content-Encoding"), rec.Body.Len())
			}
			lastBody = rec.Body.Bytes()
		}
		b.StopTimer()
		b.ReportMetric(float64(len(lastBody)), "wire_B/op")
		gr, err := gzip.NewReader(strings.NewReader(string(lastBody)))
		if err != nil {
			b.Fatal(err)
		}
		raw, err := io.ReadAll(gr)
		_ = gr.Close()
		if err != nil || len(raw) < 5000 {
			b.Fatalf("gunzip len=%d err=%v", len(raw), err)
		}
	})

	b.Run("large_plain", func(b *testing.B) {
		var lastLen int
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/v1/providers", nil)
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Body.Len() < 5000 {
				b.Fatalf("status=%d len=%d", rec.Code, rec.Body.Len())
			}
			lastLen = rec.Body.Len()
		}
		b.ReportMetric(float64(lastLen), "wire_B/op")
	})

	b.Run("tiny_health_with_gzip_header", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/health", nil)
			req.Header.Set("Accept-Encoding", "gzip")
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
				b.Fatalf("status=%d len=%d", rec.Code, rec.Body.Len())
			}
		}
	})
}

func BenchmarkSSEBurst(b *testing.B) {
	store, err := projectstore.Open(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()

	db, err := store.Create(context.Background(), projectstore.NewProject{Name: "sse-bench"})
	if err != nil {
		b.Fatal(err)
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

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/v1/projects/"+pid+"/events", nil)
	if err != nil {
		b.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		b.Fatal(err)
	}
	defer resp.Body.Close()

	rd := bufio.NewReaderSize(resp.Body, 64<<10)
	// Consume initial retry + connected comment + blank line.
	for {
		line, err := rd.ReadString('\n')
		if err != nil {
			b.Fatalf("handshake read: %v", err)
		}
		if line == "\n" {
			break
		}
	}

	const burstSize = 64
	fields := map[string]any{
		"agent_id":   "agent_bench",
		"session_id": "sess_bench",
		"text":       "token delta burst payload chunk",
	}

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		for range burstSize {
			hub.Publish(pid, events.MessageDelta, fields)
		}
		seen := 0
		for seen < burstSize {
			line, err := rd.ReadString('\n')
			if err != nil {
				b.Fatalf("stream read: %v", err)
			}
			if strings.HasPrefix(line, "id: ") {
				seen++
			}
		}
		// Drain trailing lines of the final event up to blank line.
		for {
			line, err := rd.ReadString('\n')
			if err != nil {
				b.Fatalf("tail read: %v", err)
			}
			if line == "\n" {
				break
			}
		}
	}
}
