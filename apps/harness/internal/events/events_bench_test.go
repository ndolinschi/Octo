package events

import (
	"fmt"
	"sync/atomic"
	"testing"
)

func BenchmarkHubPublishNoSubs(b *testing.B) {
	h := NewHub()
	fields := map[string]any{
		"agent_id":   "agent_123",
		"session_id": "sess_1",
		"text":       "streaming token delta payload",
	}
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		h.Publish("p1", MessageDelta, fields)
	}
}

func BenchmarkHubPublish(b *testing.B) {
	fields := map[string]any{
		"agent_id":   "agent_123",
		"session_id": "sess_1",
		"text":       "streaming token delta payload",
	}

	b.Run("single_project", func(b *testing.B) {
		h := NewHub()
		ch, cancel := h.Subscribe("p1")
		defer cancel()

		b.ReportAllocs()
		b.ResetTimer()
		pending := 0
		for i := 0; i < b.N; i++ {
			h.Publish("p1", MessageDelta, fields)
			pending++
			if pending == subBuffer/2 {
				for range pending {
					ev, ok := <-ch
					if !ok || len(ev.Data) == 0 {
						b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
					}
				}
				pending = 0
			}
		}
		for range pending {
			ev, ok := <-ch
			if !ok || len(ev.Data) == 0 {
				b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
			}
		}
	})

	b.Run("parallel_projects", func(b *testing.B) {
		h := NewHub()
		var nextID atomic.Int64
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			pid := fmt.Sprintf("p-%d", nextID.Add(1))
			ch, cancel := h.Subscribe(pid)
			defer cancel()
			pending := 0
			for pb.Next() {
				h.Publish(pid, MessageDelta, fields)
				pending++
				if pending == subBuffer/2 {
					for range pending {
						ev, ok := <-ch
						if !ok || len(ev.Data) == 0 {
							b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
						}
					}
					pending = 0
				}
			}
			for range pending {
				ev, ok := <-ch
				if !ok || len(ev.Data) == 0 {
					b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
				}
			}
		})
	})
}

func BenchmarkHubPublishDeltaUTF8(b *testing.B) {
	h := NewHub()
	ch, cancel := h.Subscribe("p1")
	defer cancel()

	const utf8Delta = "Streaming UTF-8 token — «Привет, мир!» 🚀"
	b.ReportAllocs()
	b.ResetTimer()
	pending := 0
	for i := 0; i < b.N; i++ {
		h.PublishDelta("p1", "sess_1", "agent_123", utf8Delta)
		pending++
		if pending == subBuffer/2 {
			for range pending {
				ev, ok := <-ch
				if !ok || len(ev.Data) == 0 {
					b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
				}
			}
			pending = 0
		}
	}
	for range pending {
		ev, ok := <-ch
		if !ok || len(ev.Data) == 0 {
			b.Fatalf("subscriber dropped or empty payload: ok=%v len=%d", ok, len(ev.Data))
		}
	}
}
