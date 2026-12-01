package bridge_test

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Over a real SSE connection: what the scripted agent does before it writes
// (thought, plan, tool call) reaches a subscriber at once, and its text arrives
// chunk by chunk, not in one lump.
func TestLiveACPEventsReachAnSSESubscriberWithoutDelay(t *testing.T) {
	e := newACPEnv(t, nil, nil)
	p := e.acpProject(t)
	ch := e.subscribe(t, p.ID)
	e.into(t, "POST", "/v1/projects/"+p.ID+"/messages", map[string]string{"text": "[live] go"}, http.StatusAccepted, nil)

	type got struct {
		ev sseEvent
		at time.Time
	}
	var all []got
	timeout := time.After(30 * time.Second)
loop:
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				t.Fatal("stream ended early")
			}
			all = append(all, got{ev, time.Now()})
			if ev.Type == "turn.finished" {
				break loop
			}
		case <-timeout:
			t.Fatal("timed out")
		}
	}
	sent := func(text string) time.Time {
		text = strings.TrimPrefix(text, "t=")
		head, _, _ := strings.Cut(text, ";")
		ns, err := strconv.ParseInt(head, 10, 64)
		if err != nil {
			t.Fatalf("no send time in %q", text)
		}
		return time.Unix(0, ns)
	}
	var thoughts, chunks, plans, tools int
	var lastChunk, prevAt time.Time
	var gaps int // chunks that reached the subscriber apart from the one before
	var late []string
	var firstThoughtLatency time.Duration
	for _, g := range all {
		text, _ := g.ev.Data["text"].(string)
		at := prevAt
		prevAt = g.at
		switch g.ev.Type {
		case "message.thinking_delta":
			if thoughts == 0 {
				firstThoughtLatency = g.at.Sub(sent(text))
			}
			thoughts++
		case "message.delta":
			if !strings.Contains(text, ";c") {
				continue
			}
			// The delta path's own delay: from when the chunk was sent, or from
			// when the event before it reached the subscriber if that came later.
			// The harness reads one agent's updates in order, and the plan and
			// tool result just before the first chunk are written to SQLite
			// before they are published; on a loaded CI runner that write alone
			// took 300 ms and was billed to the first chunk (CI runs 46012737961,
			// 46260456538). Text that is held back and sent in a lump still fails
			// by the gap check below.
			start := sent(text)
			if at.After(start) {
				start = at
			}
			// One pause of the whole process (go test -race with the suite
			// running) can still hold a chunk; two may be late, none by a second.
			if lat := g.at.Sub(start); lat > time.Second {
				t.Fatalf("chunk %q took %v through the SSE connection", text, lat)
			} else if lat > 250*time.Millisecond {
				late = append(late, fmt.Sprintf("chunk %q took %v", text, lat))
			}
			if chunks > 0 && g.at.Sub(lastChunk) >= 10*time.Millisecond {
				gaps++
			}
			lastChunk = g.at
			chunks++
		case "agent.plan":
			plans++
		case "tool.started":
			tools++
		}
	}
	if firstThoughtLatency > 250*time.Millisecond || thoughts == 0 {
		t.Fatalf("first thought: %d deltas, latency %v", thoughts, firstThoughtLatency)
	}
	// The agent sends a chunk every 20 ms, so they arrive apart (19 gaps here).
	// Text held back until the turn ends comes in one lump (no gaps); a few
	// chunks queued behind one slow write before the text are tolerated.
	if len(late) > 2 {
		t.Fatalf("%d chunks late through the SSE connection: %s", len(late), strings.Join(late, "; "))
	}
	if chunks != 20 || gaps < 4 {
		t.Fatalf("text: %d deltas, %d of them apart from the one before, want 20 arriving one by one", chunks, gaps)
	}
	if plans != 2 || tools != 1 {
		t.Fatalf("plans=%d tools=%d", plans, tools)
	}
	// The plan is also on the agent row.
	var agents struct {
		Agents []struct {
			ID   string `json:"id"`
			Plan []struct{ Content, Status, Priority string }
		}
	}
	e.into(t, "GET", "/v1/projects/"+p.ID+"/agents", nil, 200, &agents)
	if len(agents.Agents) != 1 || len(agents.Agents[0].Plan) != 2 || agents.Agents[0].Plan[0].Status != "completed" {
		t.Fatalf("agents = %+v", agents)
	}
}
