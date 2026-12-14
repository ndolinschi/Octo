package openaiclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

type responsesRequest struct {
	Model           string          `json:"model"`
	Instructions    string          `json:"instructions,omitempty"`
	Input           []any           `json:"input"`
	MaxOutputTokens int64           `json:"max_output_tokens,omitempty"`
	Temperature     *float64        `json:"temperature,omitempty"`
	Tools           []responsesTool `json:"tools,omitempty"`
	ToolChoice      any             `json:"tool_choice,omitempty"`
	Stream          bool            `json:"stream"`
}

type responsesTool struct {
	Type        string         `json:"type"`
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters"`
}

type responsesUsage struct {
	InputTokens        int64 `json:"input_tokens"`
	OutputTokens       int64 `json:"output_tokens"`
	InputTokensDetails *struct {
		CachedTokens int64 `json:"cached_tokens"`
	} `json:"input_tokens_details"`
}

type responsesOutputItem struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
	Content   []struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Refusal string `json:"refusal"`
	} `json:"content"`
	Summary []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"summary"`
}

type responsesObject struct {
	ID                string                `json:"id"`
	Model             string                `json:"model"`
	Status            string                `json:"status"`
	Output            []responsesOutputItem `json:"output"`
	IncompleteDetails *struct {
		Reason string `json:"reason"`
	} `json:"incomplete_details"`
	Error *struct {
		Code    any    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
	Usage *responsesUsage `json:"usage"`
}

func buildResponsesRequest(params anthropic.MessageNewParams, temp *float64, stream bool) responsesRequest {
	req := responsesRequest{
		Model:           string(params.Model),
		Instructions:    systemPromptText(params.System),
		MaxOutputTokens: params.MaxTokens,
		Temperature:     temp,
		Stream:          stream,
	}
	for _, m := range params.Messages {
		req.Input = append(req.Input, translateResponsesItems(m)...)
	}
	for _, t := range params.Tools {
		if t.OfTool == nil {
			continue
		}
		var desc string
		if t.OfTool.Description.Valid() {
			desc = t.OfTool.Description.Value
		}
		req.Tools = append(req.Tools, responsesTool{
			Type:        "function",
			Name:        t.OfTool.Name,
			Description: desc,
			Parameters:  marshalToolSchema(t.OfTool.InputSchema),
		})
	}
	req.ToolChoice = translateResponsesToolChoice(params.ToolChoice)
	return req
}

func translateResponsesToolChoice(tc anthropic.ToolChoiceUnionParam) any {
	switch {
	case tc.OfAuto != nil:
		return "auto"
	case tc.OfAny != nil:
		return "required"
	case tc.OfNone != nil:
		return "none"
	case tc.OfTool != nil:
		return map[string]any{"type": "function", "name": tc.OfTool.Name}
	}
	return nil
}

func translateResponsesItems(m anthropic.MessageParam) []any {
	blocks := blocksOf(m)
	if m.OfAssistant != nil {
		var out []any
		var textBuf string
		flushText := func() {
			if textBuf != "" {
				out = append(out, map[string]any{
					"type":    "message",
					"role":    "assistant",
					"content": []map[string]any{{"type": "output_text", "text": textBuf}},
				})
				textBuf = ""
			}
		}
		for _, b := range blocks {
			switch {
			case b.OfText != nil:
				textBuf += b.OfText.Text
			case b.OfToolUse != nil:
				flushText()
				out = append(out, map[string]any{
					"type":      "function_call",
					"call_id":   b.OfToolUse.ID,
					"name":      b.OfToolUse.Name,
					"arguments": marshalArgumentsJSON(b.OfToolUse.Input),
				})
			}
		}
		flushText()
		return out
	}

	var out []any
	var content []map[string]any
	flushUser := func() {
		if len(content) > 0 {
			out = append(out, map[string]any{
				"type":    "message",
				"role":    "user",
				"content": content,
			})
			content = nil
		}
	}
	for _, b := range blocks {
		switch {
		case b.OfToolResult != nil:
			flushUser()
			output, imgs := toolResultText(b.OfToolResult)
			out = append(out, map[string]any{
				"type":    "function_call_output",
				"call_id": b.OfToolResult.ToolUseID,
				"output":  output,
			})
			for _, u := range imgs {
				content = append(content, map[string]any{"type": "input_image", "image_url": u})
			}
		case b.OfText != nil:
			content = append(content, map[string]any{"type": "input_text", "text": b.OfText.Text})
		case b.OfImage != nil:
			if u := imageDataURL(b.OfImage); u != "" {
				content = append(content, map[string]any{"type": "input_image", "image_url": u})
			}
		}
	}
	flushUser()
	return out
}

func (c *Client) createResponses(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header) (anthropic.Message, http.Header, error) {
	reqBody := buildResponsesRequest(params, temp, false)
	resp, err := c.doPost(ctx, "/responses", string(params.Model), reqBody, false, headers)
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
	var ro responsesObject
	if err := json.Unmarshal(raw, &ro); err != nil {
		return anthropic.Message{}, hdr, fmt.Errorf("decode responses object: %w", err)
	}
	if ro.Error != nil && ro.Error.Message != "" {
		ae := &APIError{StatusCode: resp.StatusCode, Message: ro.Error.Message}
		if ro.Error.Code != nil {
			ae.Code = fmt.Sprint(ro.Error.Code)
		}
		return anthropic.Message{}, hdr, ae
	}
	msg, err := responsesObjectToMessage(ro, string(params.Model))
	return msg, hdr, err
}

func (c *Client) streamResponses(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error) {
	reqBody := buildResponsesRequest(params, temp, true)
	resp, err := c.doPost(ctx, "/responses", string(params.Model), reqBody, true, headers)
	var hdr http.Header
	if resp != nil {
		hdr = resp.Header
	}
	if err != nil {
		return anthropic.Message{}, hdr, err
	}
	defer resp.Body.Close()

	var (
		id, model, status, incompleteReason string
		textBuf, thinkBuf                   strings.Builder
		usage                               usageOut
		completedObj                        *responsesObject
		sawDone                             bool
	)
	type fcAcc struct {
		itemID    string
		callID    string
		name      string
		arguments strings.Builder
	}
	var calls []*fcAcc
	byItemID := map[string]*fcAcc{}
	byOutIdx := map[int]*fcAcc{}

	getCall := func(itemID string, outIdx int) *fcAcc {
		if itemID != "" {
			if c := byItemID[itemID]; c != nil {
				return c
			}
		}
		if outIdx >= 0 {
			if c := byOutIdx[outIdx]; c != nil {
				return c
			}
		}
		acc := &fcAcc{itemID: itemID}
		calls = append(calls, acc)
		if itemID != "" {
			byItemID[itemID] = acc
		}
		if outIdx >= 0 {
			byOutIdx[outIdx] = acc
		}
		return acc
	}

	streamErr := readSSE(resp.Body, func(eventName, data string) (bool, error) {
		if data == "[DONE]" {
			sawDone = true
			return true, nil
		}
		var env struct {
			Type        string               `json:"type"`
			Delta       string               `json:"delta"`
			ItemID      string               `json:"item_id"`
			OutputIndex *int                 `json:"output_index"`
			Arguments   string               `json:"arguments"`
			Item        *responsesOutputItem `json:"item"`
			Response    *responsesObject     `json:"response"`
			Error       *struct {
				Code    any    `json:"code"`
				Message string `json:"message"`
				Type    string `json:"type"`
			} `json:"error"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal([]byte(data), &env); err != nil {
			return false, fmt.Errorf("decode responses stream event: %w", err)
		}
		evType := env.Type
		if evType == "" {
			evType = eventName
		}
		outIdx := -1
		if env.OutputIndex != nil {
			outIdx = *env.OutputIndex
		}

		switch evType {
		case "response.created", "response.in_progress":
			if env.Response != nil {
				if env.Response.ID != "" {
					id = env.Response.ID
				}
				if env.Response.Model != "" {
					model = env.Response.Model
				}
			}
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			if env.Delta != "" {
				thinkBuf.WriteString(env.Delta)
				if onThinking != nil {
					onThinking(env.Delta)
				}
			}
		case "response.output_text.delta":
			if env.Delta != "" {
				textBuf.WriteString(env.Delta)
				if onText != nil {
					onText(env.Delta)
				}
			}
		case "response.output_item.added":
			if env.Item != nil && env.Item.Type == "function_call" {
				acc := getCall(env.Item.ID, outIdx)
				if env.Item.CallID != "" {
					acc.callID = env.Item.CallID
				}
				if env.Item.Name != "" {
					acc.name = env.Item.Name
				}
				if env.Item.Arguments != "" && acc.arguments.Len() == 0 {
					acc.arguments.WriteString(env.Item.Arguments)
				}
			}
		case "response.function_call_arguments.delta":
			if env.Delta != "" {
				acc := getCall(env.ItemID, outIdx)
				acc.arguments.WriteString(env.Delta)
			}
		case "response.function_call_arguments.done":
			if env.Arguments != "" {
				acc := getCall(env.ItemID, outIdx)
				acc.arguments.Reset()
				acc.arguments.WriteString(env.Arguments)
			}
		case "response.output_item.done":
			if env.Item != nil {
				switch env.Item.Type {
				case "function_call":
					acc := getCall(env.Item.ID, outIdx)
					if env.Item.CallID != "" {
						acc.callID = env.Item.CallID
					}
					if env.Item.Name != "" {
						acc.name = env.Item.Name
					}
					if env.Item.Arguments != "" {
						acc.arguments.Reset()
						acc.arguments.WriteString(env.Item.Arguments)
					}
				case "message":
					if textBuf.Len() == 0 {
						for _, ct := range env.Item.Content {
							if ct.Text != "" {
								textBuf.WriteString(ct.Text)
								if onText != nil {
									onText(ct.Text)
								}
							}
						}
					}
				case "reasoning":
					if thinkBuf.Len() == 0 {
						for _, s := range env.Item.Summary {
							if s.Text != "" {
								thinkBuf.WriteString(s.Text)
								if onThinking != nil {
									onThinking(s.Text)
								}
							}
						}
						for _, ct := range env.Item.Content {
							if ct.Text != "" {
								thinkBuf.WriteString(ct.Text)
								if onThinking != nil {
									onThinking(ct.Text)
								}
							}
						}
					}
				}
			}
		case "response.completed", "response.incomplete":
			if env.Response != nil {
				completedObj = env.Response
				if env.Response.ID != "" {
					id = env.Response.ID
				}
				if env.Response.Model != "" {
					model = env.Response.Model
				}
				status = env.Response.Status
				if env.Response.IncompleteDetails != nil {
					incompleteReason = env.Response.IncompleteDetails.Reason
				}
				if env.Response.Usage != nil {
					usage = translateResponsesUsage(env.Response.Usage)
				}
			}
		case "response.failed":
			ae := &APIError{StatusCode: http.StatusBadGateway, Message: "response failed"}
			if env.Response != nil && env.Response.Error != nil {
				ae.Message = env.Response.Error.Message
				if env.Response.Error.Code != nil {
					ae.Code = fmt.Sprint(env.Response.Error.Code)
				}
			}
			return false, ae
		case "error":
			ae := &APIError{StatusCode: http.StatusBadGateway, Message: env.Message}
			if env.Error != nil {
				ae.Message = env.Error.Message
				ae.Type = env.Error.Type
				if env.Error.Code != nil {
					ae.Code = fmt.Sprint(env.Error.Code)
				}
			}
			if ae.Message == "" {
				ae.Message = data
			}
			return false, ae
		}
		return false, nil
	})

	if model == "" {
		model = string(params.Model)
	}
	var outCalls []toolCallOut
	for _, c := range calls {
		callID := c.callID
		if callID == "" {
			callID = c.itemID
		}
		outCalls = append(outCalls, toolCallOut{
			ID:        callID,
			Name:      c.name,
			Arguments: c.arguments.String(),
		})
	}
	if len(outCalls) == 0 && textBuf.Len() == 0 && thinkBuf.Len() == 0 && completedObj != nil {
		msg, err := responsesObjectToMessage(*completedObj, string(params.Model))
		if streamErr != nil {
			return msg, hdr, streamErr
		}
		return msg, hdr, err
	}
	msg, berr := buildAnthropicMessage(
		id, model,
		mapResponsesStopReason(status, incompleteReason, len(outCalls) > 0), "",
		thinkBuf.String(), textBuf.String(), outCalls, usage,
	)
	if streamErr != nil {
		return msg, hdr, streamErr
	}
	if !sawDone && completedObj == nil && textBuf.Len() == 0 && thinkBuf.Len() == 0 && len(outCalls) == 0 {
		return msg, hdr, errors.New("openai responses stream ended without completion")
	}
	return msg, hdr, berr
}

func responsesObjectToMessage(ro responsesObject, fallbackModel string) (anthropic.Message, error) {
	var textBuf, thinkBuf strings.Builder
	var calls []toolCallOut
	for _, item := range ro.Output {
		switch item.Type {
		case "reasoning":
			for _, s := range item.Summary {
				thinkBuf.WriteString(s.Text)
			}
			for _, c := range item.Content {
				thinkBuf.WriteString(c.Text)
			}
		case "message":
			for _, c := range item.Content {
				if c.Text != "" {
					textBuf.WriteString(c.Text)
				} else if c.Refusal != "" {
					textBuf.WriteString(c.Refusal)
				}
			}
		case "function_call":
			callID := item.CallID
			if callID == "" {
				callID = item.ID
			}
			calls = append(calls, toolCallOut{
				ID:        callID,
				Name:      item.Name,
				Arguments: item.Arguments,
			})
		}
	}
	model := ro.Model
	if model == "" {
		model = fallbackModel
	}
	var reason string
	if ro.IncompleteDetails != nil {
		reason = ro.IncompleteDetails.Reason
	}
	return buildAnthropicMessage(
		ro.ID, model,
		mapResponsesStopReason(ro.Status, reason, len(calls) > 0), "",
		thinkBuf.String(), textBuf.String(), calls, translateResponsesUsage(ro.Usage),
	)
}

func translateResponsesUsage(u *responsesUsage) usageOut {
	if u == nil {
		return usageOut{}
	}
	var cached int64
	if u.InputTokensDetails != nil {
		cached = u.InputTokensDetails.CachedTokens
	}
	return usageOut{
		InputTokens:     max(0, u.InputTokens-cached),
		OutputTokens:    u.OutputTokens,
		CacheReadTokens: cached,
	}
}

func mapResponsesStopReason(status, incompleteReason string, hasTools bool) string {
	if status == "incomplete" {
		if incompleteReason == "content_filter" {
			return string(anthropic.StopReasonRefusal)
		}
		return string(anthropic.StopReasonMaxTokens)
	}
	if hasTools {
		return string(anthropic.StopReasonToolUse)
	}
	return string(anthropic.StopReasonEndTurn)
}
