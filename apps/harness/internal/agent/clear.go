package agent

import (
	"fmt"
	"strings"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

// ClearPolicy replaces old tool results with one-line stubs once a request
// grows past a share of the model's window, before anything is summarised
// (Anthropic's context editing, applied by the client). The stored messages are
// never touched: only the copy the loop sends.
type ClearPolicy struct {
	// WindowTokens is the model's context window.
	WindowTokens int64
	// Fraction of the window past which clearing starts (0.6 when zero).
	Fraction float64
	// Keep is how many of the most recent tool results stay whole (5 when zero).
	Keep int
}

// DefaultKeep is how many recent tool calls keep their results.
const DefaultKeep = 5

// StubPrefix starts every stub.
const StubPrefix = "[cleared: "

// ClearObserver is implemented by a Sink that wants to know how many tool
// results a request had cleared.
type ClearObserver interface{ Cleared(n int) }

// estimateTokens is the harness's size estimate: four characters a token.
func estimateTokens(chars int) int64 { return int64((chars + 3) / 4) }

// Apply returns messages with old tool results cleared when the request
// (system, tools and messages) is estimated above the policy's share of the
// window, and how many results it cleared. Results already cleared stay cleared.
func (p ClearPolicy) Apply(systemChars, toolsChars int, messages []anthropic.MessageParam) ([]anthropic.MessageParam, int) {
	if p.WindowTokens <= 0 {
		return messages, 0
	}
	frac, keep := p.Fraction, p.Keep
	if frac <= 0 {
		frac = 0.6
	}
	if keep <= 0 {
		keep = DefaultKeep
	}
	// Walk the typed messages: size first, then (only past the threshold) a copy with old results stubbed.
	type pos struct{ m, b int }
	calls := map[string]*anthropic.ToolUseBlockParam{}
	var results []pos
	chars := 2 // the JSON array wraps the messages
	for mi, msg := range messages {
		if mi > 0 {
			chars++
		}
		chars += messageChars(msg)
		for bi, blk := range messageBlocks(msg) {
			if tu := blk.OfToolUse; tu != nil {
				calls[tu.ID] = tu
			}
			if blk.OfToolResult != nil {
				results = append(results, pos{mi, bi})
			}
		}
	}
	if float64(estimateTokens(chars+systemChars+toolsChars)) <= frac*float64(p.WindowTokens) {
		return messages, 0
	}
	if len(results) <= keep {
		return messages, 0
	}
	out := append([]anthropic.MessageParam(nil), messages...)
	cloned := map[int]bool{}
	cleared := 0
	for _, r := range results[:len(results)-keep] {
		blocks := messageBlocks(out[r.m])
		if r.b >= len(blocks) || blocks[r.b].OfToolResult == nil {
			continue
		}
		tr := blocks[r.b].OfToolResult
		text := toolResultText(tr.Content)
		if strings.HasPrefix(text, StubPrefix) {
			continue
		}
		if !cloned[r.m] {
			out[r.m] = cloneMessage(out[r.m])
			cloned[r.m] = true
			blocks = messageBlocks(out[r.m])
			tr = blocks[r.b].OfToolResult
		}
		stubbed := anthropic.NewToolResultBlock(tr.ToolUseID, stub(callMap(calls[tr.ToolUseID]), text), tr.IsError.Or(false))
		blocks[r.b] = stubbed
		cleared++
	}
	if cleared == 0 {
		return messages, 0
	}
	return out, cleared
}

func messageBlocks(m anthropic.MessageParam) []anthropic.ContentBlockParamUnion {
	switch {
	case m.OfUser != nil:
		return m.OfUser.Content
	case m.OfAssistant != nil:
		return m.OfAssistant.Content
	default:
		return nil
	}
}

func cloneMessage(m anthropic.MessageParam) anthropic.MessageParam {
	switch {
	case m.OfUser != nil:
		u := *m.OfUser
		u.Content = append([]anthropic.ContentBlockParamUnion(nil), u.Content...)
		return anthropic.MessageParam{OfUser: &u}
	case m.OfAssistant != nil:
		a := *m.OfAssistant
		a.Content = append([]anthropic.ContentBlockParamUnion(nil), a.Content...)
		return anthropic.MessageParam{OfAssistant: &a}
	default:
		return m
	}
}

func messageChars(m anthropic.MessageParam) int {
	n := 24 // role and JSON keys
	if m.OfSystem != nil {
		for _, b := range m.OfSystem.Content {
			n += len(b.Text) + 16
		}
		return n
	}
	for _, b := range messageBlocks(m) {
		n += blockChars(b)
	}
	return n
}

func blockChars(b anthropic.ContentBlockParamUnion) int {
	switch {
	case b.OfText != nil:
		return len(b.OfText.Text) + 16
	case b.OfToolUse != nil:
		n := len(b.OfToolUse.ID) + len(b.OfToolUse.Name) + 32
		if b.OfToolUse.Input != nil {
			n += len(fmt.Sprintf("%v", b.OfToolUse.Input))
		}
		return n
	case b.OfToolResult != nil:
		return len(toolResultText(b.OfToolResult.Content)) + 32
	case b.OfThinking != nil:
		return len(b.OfThinking.Thinking) + 16
	default:
		return 32
	}
}

func toolResultText(content []anthropic.ToolResultBlockParamContentUnion) string {
	var b strings.Builder
	for _, c := range content {
		if c.OfText != nil {
			b.WriteString(c.OfText.Text)
		}
	}
	return b.String()
}

func callMap(call *anthropic.ToolUseBlockParam) map[string]any {
	if call == nil {
		return nil
	}
	m := map[string]any{"name": call.Name}
	if in, ok := call.Input.(map[string]any); ok {
		m["input"] = in
	}
	return m
}

// stub is "[cleared: read_file src/x.go, 412 lines]".
func stub(call map[string]any, text string) string {
	name, key := "tool", ""
	if call != nil {
		if n, ok := call["name"].(string); ok {
			name = n
		}
		if in, ok := call["input"].(map[string]any); ok {
			for _, k := range []string{"path", "command", "title", "query", "pattern", "task"} {
				if v, ok := in[k].(string); ok && v != "" {
					key = " " + oneLine(v, 60)
					break
				}
			}
		}
	}
	size := fmt.Sprintf("%d bytes", len(text))
	if n := strings.Count(text, "\n") + 1; n > 1 {
		size = fmt.Sprintf("%d lines", n)
	}
	return fmt.Sprintf("%s%s%s, %s]", StubPrefix, name, key, size)
}

func oneLine(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "..."
	}
	return s
}
