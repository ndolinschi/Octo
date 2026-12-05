package events

import (
	"encoding/json"
	"sync"
	"testing"
)

func TestHubSeqAndIsolation(t *testing.T) {
	h := NewHub()
	a, cancelA := h.Subscribe("a")
	defer cancelA()
	b, cancelB := h.Subscribe("b")
	defer cancelB()

	h.Publish("a", AgentCreated, map[string]any{"x": 1})
	h.Publish("a", AgentUpdated, nil)
	h.Publish("b", NoteChanged, nil)

	e1, e2 := <-a, <-a
	if e1.Seq != 1 || e2.Seq != 2 {
		t.Fatalf("seq = %d,%d", e1.Seq, e2.Seq)
	}
	var m map[string]any
	if err := json.Unmarshal(e1.Data, &m); err != nil {
		t.Fatal(err)
	}
	if m["type"] != AgentCreated || m["seq"].(float64) != 1 || m["x"].(float64) != 1 {
		t.Fatalf("payload = %v", m)
	}
	if eb := <-b; eb.Seq != 1 {
		t.Fatalf("project b seq = %d, want 1", eb.Seq)
	}
	select {
	case e := <-a:
		t.Fatalf("project a received foreign event %v", e)
	default:
	}
}

func TestHubDropsLaggingSubscriber(t *testing.T) {
	h := NewHub()
	ch, cancel := h.Subscribe("p")
	defer cancel()
	for range subBuffer + 1 {
		h.Publish("p", MessageDelta, nil)
	}
	n := 0
	for range ch {
		n++
	}
	if n != subBuffer {
		t.Fatalf("drained %d events, want %d before close", n, subBuffer)
	}
}

func TestHubForgetThenCancelIsSafe(t *testing.T) {
	h := NewHub()
	ch, cancel := h.Subscribe("p")
	h.Forget("p")
	if _, ok := <-ch; ok {
		t.Fatal("channel should be closed by Forget")
	}
	cancel()
}

func TestPublishAllReachesEveryProjectStream(t *testing.T) {
	h := NewHub()
	a, cancelA := h.Subscribe("a")
	defer cancelA()
	b, cancelB := h.Subscribe("b")
	defer cancelB()
	h.Publish("a", AgentCreated, nil)
	h.PublishAll(SettingsChanged, map[string]any{"ids": []string{"HARNESS_MODEL_FAST"}})

	<-a // agent.created
	for name, ch := range map[string]<-chan Event{"a": a, "b": b} {
		ev := <-ch
		if ev.Type != SettingsChanged {
			t.Fatalf("%s: type = %s", name, ev.Type)
		}
		var m map[string]any
		if err := json.Unmarshal(ev.Data, &m); err != nil {
			t.Fatal(err)
		}
		if ids, _ := m["ids"].([]any); len(ids) != 1 || ids[0] != "HARNESS_MODEL_FAST" || m["type"] != SettingsChanged {
			t.Fatalf("%s: data = %s", name, ev.Data)
		}
	}
}

func TestHubNoSubsStillAdvancesSeqAndDoesNotMutateFields(t *testing.T) {
	h := NewHub()
	fields := map[string]any{
		"agent_id": "a1",
		"text":     "hello\n\t\"world\" <tag> & café",
		"type":     "caller-type-ignored",
		"seq":      999,
		"count":    42,
		"ok":       true,
		"empty":    nil,
	}
	h.Publish("p", MessageDelta, fields)
	h.Publish("p", MessageDelta, fields)

	if fields["type"] != "caller-type-ignored" || fields["seq"] != 999 || len(fields) != 7 {
		t.Fatalf("caller fields mutated: %+v", fields)
	}

	ch, cancel := h.Subscribe("p")
	defer cancel()
	h.Publish("p", MessageDelta, fields)

	ev := <-ch
	if ev.Seq != 3 {
		t.Fatalf("seq after 2 unsubscribed publishes = %d, want 3", ev.Seq)
	}
	var got map[string]any
	if err := json.Unmarshal(ev.Data, &got); err != nil {
		t.Fatalf("unmarshal %s: %v", ev.Data, err)
	}
	if got["type"] != MessageDelta || got["seq"].(float64) != 3 {
		t.Fatalf("type/seq override failed: %+v", got)
	}
	if got["text"] != fields["text"] || got["agent_id"] != "a1" || got["count"].(float64) != 42 || got["ok"] != true {
		t.Fatalf("fields mismatch: %+v", got)
	}
	if _, exists := got["empty"]; !exists || got["empty"] != nil {
		t.Fatalf("nil field missing or non-nil: %+v", got)
	}
}

func TestMarshalPayloadEscapingParity(t *testing.T) {
	cases := []string{
		"",
		"plain ascii",
		`quotes "and" \slashes\`,
		"lines\nand\r\ttabs",
		"html <script>&amp;</script>",
		"unicode café 日本語 \u2028 line-sep \u2029 para-sep",
		"invalid utf8 \xff\xfe bytes",
		"ctrl \x00 \x07 \x1f",
	}
	for _, s := range cases {
		data, err := marshalPayload("test.ev", 7, map[string]any{"s": s})
		if err != nil {
			t.Fatalf("marshalPayload(%q): %v", s, err)
		}
		var m map[string]any
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatalf("json.Unmarshal(%s): %v", data, err)
		}
		wantBytes, _ := json.Marshal(s)
		var wantStr string
		_ = json.Unmarshal(wantBytes, &wantStr)
		if m["s"] != wantStr {
			t.Fatalf("for %q: got %q, want %q (raw=%s)", s, m["s"], wantStr, data)
		}
	}
}

func TestHubConcurrentProjectsRace(t *testing.T) {
	h := NewHub()
	const projects = 8
	const perProject = 200

	errCh := make(chan int64, projects)
	var wg sync.WaitGroup
	for p := range projects {
		pid := string(rune('a' + p))
		ch, cancel := h.Subscribe(pid)
		wg.Add(1)
		go func(ch <-chan Event, cancel func()) {
			defer wg.Done()
			defer cancel()
			var prev int64
			for range perProject {
				ev, ok := <-ch
				if !ok {
					return
				}
				if ev.Seq <= prev {
					errCh <- ev.Seq
					return
				}
				prev = ev.Seq
			}
		}(ch, cancel)
	}

	for p := range projects {
		wg.Add(1)
		go func(pid string) {
			defer wg.Done()
			f := map[string]any{"agent_id": "ag", "text": "tok"}
			for range perProject {
				h.Publish(pid, MessageDelta, f)
			}
		}(string(rune('a' + p)))
	}
	h.PublishAll(SettingsChanged, map[string]any{"ids": []string{"X"}})
	h.Forget("z")
	wg.Wait()
	select {
	case s := <-errCh:
		t.Fatalf("non-monotonic seq: %d", s)
	default:
	}
}
