package openaiclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

type chatRequest struct {
	Model         string        `json:"model"`
	Messages      []chatMessage `json:"messages"`
	MaxTokens     int64         `json:"max_tokens,omitempty"`
	Temperature   *float64      `json:"temperature,omitempty"`
	Stop          []string      `json:"stop,omitempty"`
	Tools         []chatTool    `json:"tools,omitempty"`
	ToolChoice    any           `json:"tool_choice,omitempty"`
	Stream        bool          `json:"stream"`
	StreamOptions *struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options,omitempty"`
}

type chatMessage struct {
	Role       string         `json:"role"`
	Content    any            `json:"content,omitempty"`
	ToolCalls  []chatToolCall `json:"tool_calls,omitempty"`
	ToolCallID string         `json:"tool_call_id,omitempty"`
}

type chatTool struct {
	Type     string           `json:"type"`
	Function chatToolFunction `json:"function"`
}

type chatToolFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters"`
}

type chatToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type chatUsage struct {
	PromptTokens        int64 `json:"prompt_tokens"`
	CompletionTokens    int64 `json:"completion_tokens"`
	PromptTokensDetails *struct {
		CachedTokens int64 `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
}

type chatResponse struct {
	ID      string `json:"id"`
	Model   string `json:"model"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Message      struct {
			Content          string         `json:"content"`
			ReasoningContent string         `json:"reasoning_content"`
			Reasoning        string         `json:"reasoning"`
			ToolCalls        []chatToolCall `json:"tool_calls"`
		} `json:"message"`
	} `json:"choices"`
	Usage *chatUsage `json:"usage"`
}

type chatChunk struct {
	ID      string `json:"id"`
	Model   string `json:"model"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Delta        struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
	} `json:"choices"`
	Usage *chatUsage `json:"usage"`
	Error *struct {
		Message string `json:"message"`
		Type    string `json:"type"`
		Code    any    `json:"code"`
	} `json:"error"`
}

func buildChatRequest(params anthropic.MessageNewParams, temp *float64, stream bool) chatRequest {
	req := chatRequest{
		Model:       string(params.Model),
		MaxTokens:   params.MaxTokens,
		Temperature: temp,
		Stop:        params.StopSequences,
		Stream:      stream,
	}
	if stream {
		req.StreamOptions = &struct {
			IncludeUsage bool `json:"include_usage"`
		}{IncludeUsage: true}
	}
	if sys := systemPromptText(params.System); sys != "" {
		req.Messages = append(req.Messages, chatMessage{Role: "system", Content: sys})
	}
	for _, m := range params.Messages {
		req.Messages = append(req.Messages, translateChatMessages(m)...)
	}
	for _, t := range params.Tools {
		if t.OfTool == nil {
			continue
		}
		var desc string
		if t.OfTool.Description.Valid() {
			desc = t.OfTool.Description.Value
		}
		req.Tools = append(req.Tools, chatTool{
			Type: "function",
			Function: chatToolFunction{
				Name:        t.OfTool.Name,
				Description: desc,
				Parameters:  marshalToolSchema(t.OfTool.InputSchema),
			},
		})
	}
	req.ToolChoice = translateChatToolChoice(params.ToolChoice)
	return req
}

func translateChatToolChoice(tc anthropic.ToolChoiceUnionParam) any {
	switch {
	case tc.OfAuto != nil:
		return "auto"
	case tc.OfAny != nil:
		return "required"
	case tc.OfNone != nil:
		return "none"
	case tc.OfTool != nil:
		return map[string]any{
			"type":     "function",
			"function": map[string]any{"name": tc.OfTool.Name},
		}
	}
	return nil
}

func translateChatMessages(m anthropic.MessageParam) []chatMessage {
	blocks := blocksOf(m)
	if m.OfAssistant != nil {
		var textBuf string
		var calls []chatToolCall
		for _, b := range blocks {
			switch {
			case b.OfText != nil:
				textBuf += b.OfText.Text
			case b.OfToolUse != nil:
				var tc chatToolCall
				tc.ID = b.OfToolUse.ID
				tc.Type = "function"
				tc.Function.Name = b.OfToolUse.Name
				tc.Function.Arguments = marshalArgumentsJSON(b.OfToolUse.Input)
				calls = append(calls, tc)
			}
		}
		msg := chatMessage{Role: "assistant", ToolCalls: calls}
		if textBuf != "" || len(calls) == 0 {
			msg.Content = textBuf
		}
		return []chatMessage{msg}
	}

	var out []chatMessage
	var parts []map[string]any
	var textOnly string
	allText := true
	flushUser := func() {
		if len(parts) == 0 {
			return
		}
		if allText {
			out = append(out, chatMessage{Role: "user", Content: textOnly})
		} else {
			out = append(out, chatMessage{Role: "user", Content: parts})
		}
		parts = nil
		textOnly = ""
		allText = true
	}
	for _, b := range blocks {
		switch {
		case b.OfToolResult != nil:
			flushUser()
			content, imgs := toolResultText(b.OfToolResult)
			out = append(out, chatMessage{
				Role:       "tool",
				ToolCallID: b.OfToolResult.ToolUseID,
				Content:    content,
			})
			for _, u := range imgs {
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": u},
				})
				allText = false
			}
		case b.OfText != nil:
			textOnly += b.OfText.Text
			parts = append(parts, map[string]any{"type": "text", "text": b.OfText.Text})
		case b.OfImage != nil:
			if u := imageDataURL(b.OfImage); u != "" {
				allText = false
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": u},
				})
			}
		}
	}
	flushUser()
	return out
}

func (c *Client) createChat(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header) (anthropic.Message, http.Header, error) {
	reqBody := buildChatRequest(params, temp, false)
	resp, err := c.doPost(ctx, "/chat/completions", string(params.Model), reqBody, false, headers)
	var hdr http.Header
	if resp != nil {
		hdr = resp.Header
	}
	if err != nil {
		return anthropic.Message{}, hdr, err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return anthropic.Message{}, hdr, err
	}
	var cr chatResponse
	if err := json.Unmarshal(raw, &cr); err != nil {
		return anthropic.Message{}, hdr, fmt.Errorf("decode chat completion: %w", err)
	}
	var finish, text, thinking string
	var calls []toolCallOut
	if len(cr.Choices) > 0 {
		ch := cr.Choices[0]
		finish = ch.FinishReason
		text = ch.Message.Content
		thinking = ch.Message.ReasoningContent
		if thinking == "" {
			thinking = ch.Message.Reasoning
		}
		for _, tc := range ch.Message.ToolCalls {
			calls = append(calls, toolCallOut{
				ID:        tc.ID,
				Name:      tc.Function.Name,
				Arguments: tc.Function.Arguments,
			})
		}
	}
	model := cr.Model
	if model == "" {
		model = string(params.Model)
	}
	msg, err := buildAnthropicMessage(cr.ID, model, mapChatFinishReason(finish, len(calls) > 0), "", thinking, text, calls, translateChatUsage(cr.Usage))
	return msg, hdr, err
}

func (c *Client) streamChat(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error) {
	reqBody := buildChatRequest(params, temp, true)
	resp, err := c.doPost(ctx, "/chat/completions", string(params.Model), reqBody, true, headers)
	var hdr http.Header
	if resp != nil {
		hdr = resp.Header
	}
	if err != nil {
		return anthropic.Message{}, hdr, err
	}
	defer resp.Body.Close()

	var (
		id, model, finish string
		textBuf, thinkBuf string
		usage             usageOut
		sawDone           bool
		calls             = map[int]*toolCallOut{}
	)
	streamErr := readSSE(resp.Body, func(_ string, data string) (bool, error) {
		if data == "[DONE]" {
			sawDone = true
			return true, nil
		}
		var ch chatChunk
		if err := json.Unmarshal([]byte(data), &ch); err != nil {
			return false, fmt.Errorf("decode chat stream chunk: %w", err)
		}
		if ch.Error != nil {
			ae := &APIError{StatusCode: http.StatusBadGateway, Type: ch.Error.Type, Message: ch.Error.Message}
			if ch.Error.Code != nil {
				ae.Code = fmt.Sprint(ch.Error.Code)
			}
			return false, ae
		}
		if ch.ID != "" {
			id = ch.ID
		}
		if ch.Model != "" {
			model = ch.Model
		}
		if ch.Usage != nil {
			usage = translateChatUsage(ch.Usage)
		}
		if len(ch.Choices) > 0 {
			c0 := ch.Choices[0]
			if c0.FinishReason != "" {
				finish = c0.FinishReason
			}
			r := c0.Delta.ReasoningContent
			if r == "" {
				r = c0.Delta.Reasoning
			}
			if r != "" {
				thinkBuf += r
				if onThinking != nil {
					onThinking(r)
				}
			}
			if c0.Delta.Content != "" {
				textBuf += c0.Delta.Content
				if onText != nil {
					onText(c0.Delta.Content)
				}
			}
			for _, tc := range c0.Delta.ToolCalls {
				cur, ok := calls[tc.Index]
				if !ok {
					cur = &toolCallOut{}
					calls[tc.Index] = cur
				}
				if tc.ID != "" {
					cur.ID = tc.ID
				}
				if tc.Function.Name != "" {
					cur.Name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					cur.Arguments += tc.Function.Arguments
				}
			}
		}
		return false, nil
	})
	if model == "" {
		model = string(params.Model)
	}
	indices := make([]int, 0, len(calls))
	for idx := range calls {
		indices = append(indices, idx)
	}
	sort.Ints(indices)
	ordered := make([]toolCallOut, 0, len(indices))
	for _, idx := range indices {
		ordered = append(ordered, *calls[idx])
	}
	msg, berr := buildAnthropicMessage(id, model, mapChatFinishReason(finish, len(ordered) > 0), "", thinkBuf, textBuf, ordered, usage)
	if streamErr != nil {
		return msg, hdr, streamErr
	}
	if !sawDone && finish == "" && textBuf == "" && thinkBuf == "" && len(ordered) == 0 {
		return msg, hdr, errors.New("openai chat stream ended without data")
	}
	return msg, hdr, berr
}

func translateChatUsage(u *chatUsage) usageOut {
	if u == nil {
		return usageOut{}
	}
	var cached int64
	if u.PromptTokensDetails != nil {
		cached = u.PromptTokensDetails.CachedTokens
	}
	return usageOut{
		InputTokens:     max(0, u.PromptTokens-cached),
		OutputTokens:    u.CompletionTokens,
		CacheReadTokens: cached,
	}
}

func mapChatFinishReason(finish string, hasTools bool) string {
	switch finish {
	case "tool_calls", "function_call":
		return string(anthropic.StopReasonToolUse)
	case "length":
		return string(anthropic.StopReasonMaxTokens)
	case "content_filter":
		return string(anthropic.StopReasonRefusal)
	case "stop", "":
		if hasTools {
			return string(anthropic.StopReasonToolUse)
		}
		return string(anthropic.StopReasonEndTurn)
	default:
		if hasTools {
			return string(anthropic.StopReasonToolUse)
		}
		return string(anthropic.StopReasonEndTurn)
	}
}
