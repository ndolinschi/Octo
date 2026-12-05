package projectstore

import (
	"encoding/json"
	"strings"
)

// ContentBlock is the API-facing block shape.
type ContentBlock struct {
	Type      string          `json:"type"`
	Text      *string         `json:"text,omitempty"`
	ID        *string         `json:"id,omitempty"`
	Name      *string         `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	ToolUseID *string         `json:"tool_use_id,omitempty"`
	Content   *string         `json:"content,omitempty"`
	IsError   *bool           `json:"is_error,omitempty"`
	// DurationMs is how long a tool_result's call ran (from its start to its result), when the harness timed it;
	// absent on rows stored before tool timings and on calls it did not time. Never part of the stored content.
	DurationMs *int64 `json:"duration_ms,omitempty"`
	// An image block ("image") names an attachment; Name is its file name.
	AttachmentID *string `json:"attachment_id,omitempty"`
	MediaType    *string `json:"media_type,omitempty"`
	Width        *int    `json:"width,omitempty"`
	Height       *int    `json:"height,omitempty"`
}

type rawBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`

	AttachmentID string `json:"attachment_id"`
	MediaType    string `json:"media_type"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
}

func firstJSONByte(b []byte) byte {
	for _, c := range b {
		switch c {
		case ' ', '\t', '\n', '\r':
		default:
			return c
		}
	}
	return 0
}

// NormalizeContent converts stored SDK content JSON (a block array or a bare
// string) into text / tool_use / tool_result blocks, dropping empty text and
// block types the UI does not render.
func NormalizeContent(raw []byte) []ContentBlock {
	switch firstJSONByte(raw) {
	case '"':
		var asString string
		if json.Unmarshal(raw, &asString) == nil && asString != "" {
			return []ContentBlock{{Type: "text", Text: &asString}}
		}
		return []ContentBlock{}
	case '[':
		var blocks []rawBlock
		if json.Unmarshal(raw, &blocks) != nil || len(blocks) == 0 {
			return []ContentBlock{}
		}
		out := make([]ContentBlock, 0, len(blocks))
		for i := range blocks {
			b := &blocks[i]
			switch b.Type {
			case "text":
				if b.Text != "" {
					text := b.Text
					out = append(out, ContentBlock{Type: "text", Text: &text})
				}
			case "image":
				if b.AttachmentID == "" {
					continue
				}
				id, mt, w, h := b.AttachmentID, b.MediaType, b.Width, b.Height
				blk := ContentBlock{Type: "image", AttachmentID: &id, MediaType: &mt, Width: &w, Height: &h}
				if b.Name != "" {
					name := b.Name
					blk.Name = &name
				}
				out = append(out, blk)
			case "tool_use":
				in := b.Input
				if len(in) == 0 {
					in = json.RawMessage(`{}`)
				}
				id, name := b.ID, b.Name
				out = append(out, ContentBlock{Type: "tool_use", ID: &id, Name: &name, Input: in})
			case "tool_result":
				id, text, isErr := b.ToolUseID, resultText(b.Content), b.IsError
				out = append(out, ContentBlock{Type: "tool_result", ToolUseID: &id, Content: &text, IsError: &isErr})
			}
		}
		return out
	default:
		return []ContentBlock{}
	}
}

func resultText(raw json.RawMessage) string {
	switch firstJSONByte(raw) {
	case '"':
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return s
		}
		return ""
	case '[':
		var parts []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
			return ""
		}
		if len(parts) == 1 {
			if parts[0].Type == "text" {
				return parts[0].Text
			}
			return ""
		}
		total := 0
		for i := range parts {
			if parts[i].Type == "text" {
				total += len(parts[i].Text)
			}
		}
		if total == 0 {
			return ""
		}
		var sb strings.Builder
		sb.Grow(total)
		for i := range parts {
			if parts[i].Type == "text" {
				sb.WriteString(parts[i].Text)
			}
		}
		return sb.String()
	default:
		return ""
	}
}
