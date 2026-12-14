package agent

import (
	"context"
	"errors"
	"net/http"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

// ModelClient abstracts the LLM transport used by Loop and Runner.
//
// CreateMessage runs a single non-streaming turn; StreamMessage runs a streaming
// turn, calling onText and onThinking (both optional) as deltas arrive. Both
// return the accumulated anthropic.Message and any HTTP response headers that
// were received (preserved even on HTTP errors such as 402 or failed streams).
type ModelClient interface {
	CreateMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header) (anthropic.Message, http.Header, error)
	StreamMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error)
}

func httpStatusCode(err error) int {
	var apiErr *anthropic.Error
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode
	}
	var sc interface{ HTTPStatusCode() int }
	if errors.As(err, &sc) {
		return sc.HTTPStatusCode()
	}
	return 0
}
