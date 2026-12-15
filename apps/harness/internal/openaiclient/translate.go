package openaiclient

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

type toolCallOut struct {
	ID        string
	Name      string
	Arguments string
}

type usageOut struct {
	InputTokens     int64
	OutputTokens    int64
	CacheReadTokens int64
}

func systemPromptText(blocks []anthropic.TextBlockParam) string {
	var parts []string
	for _, b := range blocks {
		if t := strings.TrimSpace(b.Text); t != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n\n")
}

func marshalToolSchema(schema anthropic.ToolInputSchemaParam) map[string]any {
	raw, err := json.Marshal(schema)
	if err != nil {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return map[string]any{"type": "object", "properties": map[string]any{}}
	}
	if _, ok := m["type"]; !ok {
		m["type"] = "object"
	}
	if _, ok := m["properties"]; !ok {
		m["properties"] = map[string]any{}
	}
	return m
}

func marshalArgumentsJSON(v any) string {
	switch x := v.(type) {
	case nil:
		return "{}"
	case json.RawMessage:
		s := strings.TrimSpace(string(x))
		if s == "" {
			return "{}"
		}
		return s
	case []byte:
		s := strings.TrimSpace(string(x))
		if s == "" {
			return "{}"
		}
		return s
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return "{}"
		}
		if json.Valid([]byte(s)) {
			return s
		}
		b, _ := json.Marshal(s)
		return string(b)
	default:
		b, err := json.Marshal(x)
		if err != nil || len(b) == 0 || string(b) == "null" {
			return "{}"
		}
		return string(b)
	}
}

func imageDataURL(img *anthropic.ImageBlockParam) string {
	if img == nil {
		return ""
	}
	if img.Source.OfBase64 != nil {
		mt := string(img.Source.OfBase64.MediaType)
		if mt == "" {
			mt = "image/png"
		}
		return "data:" + mt + ";base64," + img.Source.OfBase64.Data
	}
	if img.Source.OfURL != nil {
		return img.Source.OfURL.URL
	}
	return ""
}

func toolResultText(tr *anthropic.ToolResultBlockParam) (string, []string) {
	if tr == nil {
		return "", nil
	}
	var sb strings.Builder
	var imgs []string
	for _, c := range tr.Content {
		switch {
		case c.OfText != nil:
			sb.WriteString(c.OfText.Text)
		case c.OfImage != nil:
			if u := imageDataURL(c.OfImage); u != "" {
				imgs = append(imgs, u)
			}
		}
	}
	out := sb.String()
	if out == "" && tr.IsError.Valid() && tr.IsError.Value {
		out = "error"
	}
	return out, imgs
}

func blocksOf(m anthropic.MessageParam) []anthropic.ContentBlockParamUnion {
	switch {
	case m.OfUser != nil:
		return m.OfUser.Content
	case m.OfAssistant != nil:
		return m.OfAssistant.Content
	}
	return nil
}

func normalizeToolInput(raw string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return json.RawMessage("{}")
	}
	if json.Valid([]byte(trimmed)) {
		return json.RawMessage(trimmed)
	}
	b, _ := json.Marshal(map[string]any{"_raw": trimmed})
	return json.RawMessage(b)
}

// buildAnthropicMessage encodes a response in Anthropic's JSON schema and
// unmarshals it into anthropic.Message so resp.Content[i].AsAny(),
// resp.ToParam(), and resp.RawJSON() all retain valid underlying JSON.
func buildAnthropicMessage(id, model, stopReason, stopSeq, thinkingText, text string, toolCalls []toolCallOut, u usageOut) (anthropic.Message, error) {
	if id == "" {
		id = "msg_openai"
	}
	if stopReason == "" {
		if len(toolCalls) > 0 {
			stopReason = string(anthropic.StopReasonToolUse)
		} else {
			stopReason = string(anthropic.StopReasonEndTurn)
		}
	}
	content := make([]any, 0, 2+len(toolCalls))
	if thinkingText != "" {
		content = append(content, struct {
			Type      string `json:"type"`
			Thinking  string `json:"thinking"`
			Signature string `json:"signature"`
		}{
			Type:     "thinking",
			Thinking: thinkingText,
		})
	}
	if text != "" {
		content = append(content, struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}{
			Type: "text",
			Text: text,
		})
	}
	for i, tc := range toolCalls {
		callID := tc.ID
		if callID == "" {
			callID = fmt.Sprintf("call_%d", i+1)
		}
		content = append(content, struct {
			Type  string          `json:"type"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		}{
			Type:  "tool_use",
			ID:    callID,
			Name:  tc.Name,
			Input: normalizeToolInput(tc.Arguments),
		})
	}
	payload := struct {
		ID           string `json:"id"`
		Type         string `json:"type"`
		Role         string `json:"role"`
		Model        string `json:"model"`
		Content      []any  `json:"content"`
		StopReason   string `json:"stop_reason"`
		StopSequence string `json:"stop_sequence"`
		Usage        struct {
			InputTokens              int64 `json:"input_tokens"`
			OutputTokens             int64 `json:"output_tokens"`
			CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}{
		ID:           id,
		Type:         "message",
		Role:         "assistant",
		Model:        model,
		Content:      content,
		StopReason:   stopReason,
		StopSequence: stopSeq,
	}
	payload.Usage.InputTokens = u.InputTokens
	payload.Usage.OutputTokens = u.OutputTokens
	payload.Usage.CacheReadInputTokens = u.CacheReadTokens

	raw, err := json.Marshal(payload)
	if err != nil {
		return anthropic.Message{}, err
	}
	var msg anthropic.Message
	if err := json.Unmarshal(raw, &msg); err != nil {
		return anthropic.Message{}, fmt.Errorf("decode translated message: %w", err)
	}
	return msg, nil
}
