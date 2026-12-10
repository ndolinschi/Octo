package orchestrator_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

type stubPluginToolSource struct {
	mu    sync.Mutex
	calls []string
}

func (s *stubPluginToolSource) ActiveTools() []extensions.PluginTool {
	return []extensions.PluginTool{
		{
			PluginID:   "turn-meter",
			PluginName: "Turn Meter",
			Spec: extensions.ToolSpec{
				Name:         "stats",
				Description:  "Return turn and tool execution stats.",
				InputSchema:  json.RawMessage(`{"type":"object","properties":{"tag":{"type":"string"}}}`),
				OutputSchema: json.RawMessage(`{"type":"object","properties":{"calls":{"type":"integer"},"tag":{"type":"string"}}}`),
				ReadOnly:     true,
			},
		},
	}
}

func (s *stubPluginToolSource) CallTool(_ context.Context, pluginID, toolName string, input json.RawMessage, _ extensions.ToolCallMeta) (string, bool, error) {
	s.mu.Lock()
	s.calls = append(s.calls, pluginID+":"+toolName)
	n := len(s.calls)
	s.mu.Unlock()
	var in struct {
		Tag string `json:"tag"`
	}
	_ = json.Unmarshal(input, &in)
	out, _ := json.Marshal(map[string]any{"calls": n, "tag": in.Tag, "plugin": pluginID})
	return string(out), false, nil
}

// scriptedAnthropicHandler drives deterministic Messages API turns while
// recording every request's system prompt, tool list, and tool_result blocks.
type scriptedAnthropicHandler struct {
	mu        sync.Mutex
	step      int
	toolCalls []struct {
		ID, Name string
		Input    map[string]any
	}
	finalReply  string
	seenTools   [][]string
	seenSystem  []string
	toolResults []struct {
		Content string
		IsError bool
	}
}

func (h *scriptedAnthropicHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var req struct {
		System []struct {
			Text string `json:"text"`
		} `json:"system"`
		Tools []struct {
			Name string `json:"name"`
		} `json:"tools"`
		Messages []struct {
			Role    string `json:"role"`
			Content []struct {
				Type    string          `json:"type"`
				Content json.RawMessage `json:"content"`
				IsError bool            `json:"is_error"`
			} `json:"content"`
		} `json:"messages"`
	}
	_ = json.Unmarshal(body, &req)

	h.mu.Lock()
	names := make([]string, 0, len(req.Tools))
	for _, td := range req.Tools {
		names = append(names, td.Name)
	}
	h.seenTools = append(h.seenTools, names)
	if len(req.System) > 0 {
		h.seenSystem = append(h.seenSystem, req.System[0].Text)
	}
	if len(req.Messages) > 0 {
		last := req.Messages[len(req.Messages)-1]
		for _, blk := range last.Content {
			if blk.Type == "tool_result" {
				h.toolResults = append(h.toolResults, struct {
					Content string
					IsError bool
				}{Content: decodeToolResultContent(blk.Content), IsError: blk.IsError})
			}
		}
	}
	idx := h.step
	h.step++
	var resp map[string]any
	if idx < len(h.toolCalls) {
		tc := h.toolCalls[idx]
		resp = map[string]any{
			"id":          fmt.Sprintf("msg_%d", idx+1),
			"type":        "message",
			"role":        "assistant",
			"model":       "mock",
			"stop_reason": "tool_use",
			"content": []any{
				map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": tc.Input},
			},
			"usage": map[string]any{"input_tokens": 20, "output_tokens": 10},
		}
	} else {
		reply := h.finalReply
		if reply == "" {
			reply = "done"
		}
		resp = map[string]any{
			"id":          fmt.Sprintf("msg_%d", idx+1),
			"type":        "message",
			"role":        "assistant",
			"model":       "mock",
			"stop_reason": "end_turn",
			"content": []any{
				map[string]any{"type": "text", "text": reply},
			},
			"usage": map[string]any{"input_tokens": 25, "output_tokens": 12},
		}
	}
	h.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func decodeToolResultContent(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		parts := make([]string, 0, len(blocks))
		for _, b := range blocks {
			if b.Text != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return string(raw)
}

func runBuiltinTurn(t *testing.T, r *rig, pid, prompt string) {
	t.Helper()
	ch, cancel := r.hub.Subscribe(pid)
	defer cancel()
	if _, err := r.orch.Start(context.Background(), pid, prompt); err != nil {
		t.Fatalf("Start(%q): %v", prompt, err)
	}
	col := collectTurn(t, ch)
	if col.status != string(projectstore.StatusCompleted) {
		t.Fatalf("turn status = %s, want completed (%+v)", col.status, col)
	}
}
