package extensions

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

type stderrTail struct {
	name string
	mu   sync.Mutex
	buf  bytes.Buffer
	last []byte
}

func (s *stderrTail) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buf.Write(p)
	for {
		i := bytes.IndexByte(s.buf.Bytes(), '\n')
		if i < 0 {
			break
		}
		s.recordLine(string(s.buf.Next(i + 1)))
	}
	if s.buf.Len() > stderrLineCap {
		s.recordLine(string(s.buf.Next(s.buf.Len())))
	}
	return len(p), nil
}

func (s *stderrTail) recordLine(l string) {
	l = strings.TrimRight(l, "\r\n")
	if len(l) > stderrLineCap {
		l = l[:stderrLineCap] + "...(truncated)"
	}
	l = strings.ToValidUTF8(l, "")
	slog.Debug("plugin stderr", "plugin", s.name, "line", l)
	s.last = append(s.last, l...)
	s.last = append(s.last, '\n')
	if len(s.last) > stderrTailCap {
		s.last = append([]byte(nil), s.last[len(s.last)-stderrTailCap:]...)
	}
}

func (s *stderrTail) tail() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.buf.Len() > 0 {
		s.recordLine(string(s.buf.Next(s.buf.Len())))
	}
	return strings.TrimSpace(strings.ToValidUTF8(string(s.last), ""))
}

type wireMiddlewareResult struct {
	Action     middleware.Action              `json:"action"`
	Payload    json.RawMessage                `json:"payload,omitempty"`
	Response   *middleware.HTTPResponseResult `json:"response,omitempty"`
	Result     *middleware.ToolResult         `json:"result,omitempty"`
	StatusCode int                            `json:"statusCode,omitempty"`
	Status     int                            `json:"status,omitempty"`
	Headers    map[string]string              `json:"headers,omitempty"`
	Body       string                         `json:"body,omitempty"`
	Reason     string                         `json:"reason,omitempty"`
}

func decodeMiddlewareResult(hook string, raw json.RawMessage, origPayload any) (middleware.Result, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return middleware.Result{Action: middleware.ActionContinue, Payload: origPayload}, nil
	}
	var w wireMiddlewareResult
	if err := json.Unmarshal(raw, &w); err != nil {
		return middleware.Result{}, fmt.Errorf("%w: decode middleware result: %v", ErrWorkerFailed, err)
	}
	act := w.Action
	if act == "" {
		act = middleware.ActionContinue
	}
	resp := w.Response
	if resp == nil && act == middleware.ActionShortCircuit &&
		(w.StatusCode != 0 || w.Status != 0 || w.Body != "" || len(w.Headers) > 0) {
		code := w.StatusCode
		if code == 0 {
			code = w.Status
		}
		resp = &middleware.HTTPResponseResult{
			StatusCode: code,
			Headers:    w.Headers,
			Body:       w.Body,
		}
	} else if resp != nil && resp.StatusCode == 0 && w.Status != 0 {
		resp.StatusCode = w.Status
	}

	payload := origPayload
	if len(w.Payload) > 0 && string(w.Payload) != "null" {
		decoded, err := decodeHookPayload(hook, w.Payload, origPayload)
		if err != nil {
			return middleware.Result{}, fmt.Errorf("%w: decode %s payload: %v", ErrWorkerFailed, hook, err)
		}
		payload = decoded
	}
	if hook == middleware.HookBeforeToolCall && w.Result != nil {
		tc := fromOrig[middleware.ToolCallContext](payload)
		resCopy := *w.Result
		tc.Result = &resCopy
		payload = tc
	}

	return middleware.Result{
		Action:   act,
		Payload:  payload,
		Response: resp,
		Reason:   w.Reason,
	}, nil
}

func decodeHookPayload(hook string, raw json.RawMessage, origPayload any) (any, error) {
	switch hook {
	case middleware.HookHTTPRequest:
		v := fromOrig[middleware.HTTPRequestContext](origPayload)
		v.Headers = maps.Clone(v.Headers)
		return v, json.Unmarshal(raw, &v)
	case middleware.HookHTTPResponse:
		v := fromOrig[middleware.HTTPResponseContext](origPayload)
		v.Headers = maps.Clone(v.Headers)
		return v, json.Unmarshal(raw, &v)
	case middleware.HookRPCRequest, middleware.HookRPCResponse:
		v := fromOrig[middleware.RPCContext](origPayload)
		v.Params = slices.Clone(v.Params)
		v.Result = slices.Clone(v.Result)
		return v, json.Unmarshal(raw, &v)
	case middleware.HookBeforeTurn:
		v := fromOrig[middleware.TurnContext](origPayload)
		v.ExtraContextBlocks = slices.Clone(v.ExtraContextBlocks)
		v.Metadata = maps.Clone(v.Metadata)
		return v, json.Unmarshal(raw, &v)
	case middleware.HookAfterTurn:
		v := fromOrig[middleware.AfterTurnContext](origPayload)
		v.Metadata = maps.Clone(v.Metadata)
		if v.Usage != nil {
			cp := *v.Usage
			if cp.CostUSD != nil {
				c := *cp.CostUSD
				cp.CostUSD = &c
			}
			v.Usage = &cp
		}
		return v, json.Unmarshal(raw, &v)
	case middleware.HookBeforeToolCall:
		v := fromOrig[middleware.ToolCallContext](origPayload)
		v.Input = slices.Clone(v.Input)
		if v.Result != nil {
			cp := *v.Result
			v.Result = &cp
		}
		return v, json.Unmarshal(raw, &v)
	case middleware.HookAfterToolCall:
		v := fromOrig[middleware.AfterToolCallContext](origPayload)
		v.Input = slices.Clone(v.Input)
		return v, json.Unmarshal(raw, &v)
	default:
		var v any
		return v, json.Unmarshal(raw, &v)
	}
}

func fromOrig[T any](orig any) T {
	switch v := orig.(type) {
	case T:
		return v
	case *T:
		if v != nil {
			return *v
		}
	}
	var zero T
	return zero
}
