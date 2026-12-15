package anthropicclient

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/anthropics/anthropic-sdk-go/v2/option"
)

type modelCtxKey struct{}

// WithRequestModel attaches the requested model ID to ctx so ResponseObserver
// avoids re-reading and parsing the full JSON request body.
func WithRequestModel(ctx context.Context, model string) context.Context {
	if model == "" {
		return ctx
	}
	return context.WithValue(ctx, modelCtxKey{}, model)
}

func requestModelFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if m, ok := ctx.Value(modelCtxKey{}).(string); ok {
		return m
	}
	return ""
}

// ResponseObserver is told, for every HTTP response, the host the request went
// to, the model it asked for ("" when unknown) and the response headers. It
// must not retain or modify the header map.
type ResponseObserver func(host, model string, header http.Header)

type options struct {
	observer ResponseObserver
	key      func() string
	xapiKey  bool
}

// Option customizes New.
type Option func(*options)

// WithResponseObserver reports each response's headers, including error
// responses such as 429, which carry the freshest rate-limit values.
func WithResponseObserver(o ResponseObserver) Option { return func(c *options) { c.observer = o } }

// WithKeyFunc makes every request carry the key f returns at that moment
// instead of the one given to New, so a key written to the settings file takes
// effect without a restart. An empty result leaves the request as it is.
func WithKeyFunc(f func() string) Option { return func(c *options) { c.key = f } }

// WithXAPIKey sends the credential in the x-api-key header (and strips any
// Authorization header the SDK built), for endpoints such as OpenCode Zen/Go
// Anthropic Messages that expect x-api-key rather than Authorization: Bearer.
func WithXAPIKey() Option { return func(c *options) { c.xapiKey = true } }

// Client wraps anthropic.Client and implements agent.ModelClient.
type Client struct {
	anthropic.Client
}

// Wrap wraps an existing anthropic.Client as a Client.
func Wrap(c anthropic.Client) Client { return Client{Client: c} }

func New(apiKey, baseURL, octoKey string, opts ...Option) Client {
	var cfg options
	for _, o := range opts {
		o(&cfg)
	}
	reqOpts := []option.RequestOption{option.WithAPIKey(apiKey)}
	if baseURL != "" {
		reqOpts = append(reqOpts, option.WithBaseURL(baseURL))
	}
	if octoKey != "" {
		reqOpts = append(reqOpts, option.WithHeader("x-octo-key", octoKey))
	}
	if cfg.xapiKey {
		reqOpts = append(reqOpts, option.WithMiddleware(xapiKeyMiddleware(apiKey, cfg.key)))
	} else if cfg.key != nil {
		reqOpts = append(reqOpts, option.WithMiddleware(currentKey(cfg.key)))
	}
	if cfg.observer != nil {
		reqOpts = append(reqOpts, option.WithMiddleware(observe(cfg.observer)))
	}
	return Client{Client: anthropic.NewClient(reqOpts...)}
}

// CreateMessage executes a non-streaming Anthropic Messages request.
func (c Client) CreateMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header) (anthropic.Message, http.Header, error) {
	ctx = WithRequestModel(ctx, string(params.Model))
	var httpResp *http.Response
	opts := buildRequestOpts(temp, headers, &httpResp)
	full, err := c.Messages.New(ctx, params, opts...)
	var hdr http.Header
	if httpResp != nil {
		hdr = httpResp.Header
	}
	if err != nil {
		return anthropic.Message{}, hdr, err
	}
	return *full, hdr, nil
}

// StreamMessage executes a streaming Anthropic Messages request, driving
// onText and onThinking as deltas arrive and handling router compaction JSON
// responses transparently.
func (c Client) StreamMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error) {
	ctx = WithRequestModel(ctx, string(params.Model))
	var httpResp *http.Response
	opts := buildRequestOpts(temp, headers, &httpResp)
	stream := c.Messages.NewStreaming(ctx, params, opts...)
	defer stream.Close()
	var hdr http.Header
	if httpResp != nil {
		hdr = httpResp.Header
	}
	if httpResp != nil && httpResp.StatusCode < 400 && httpResp.Header.Get("x-octo-trigger") == "compact" {
		msg, err := readJSONMessage(httpResp.Body)
		return msg, hdr, err
	}
	var message anthropic.Message
	for stream.Next() {
		event := stream.Current()
		if e, ok := event.AsAny().(anthropic.ContentBlockDeltaEvent); ok {
			switch d := e.Delta.AsAny().(type) {
			case anthropic.TextDelta:
				if d.Text != "" && onText != nil {
					onText(d.Text)
				}
			case anthropic.ThinkingDelta:
				if d.Thinking != "" && onThinking != nil {
					onThinking(d.Thinking)
				}
			}
		}
		if err := message.Accumulate(event); err != nil {
			return message, hdr, err
		}
	}
	return message, hdr, stream.Err()
}

func buildRequestOpts(temp *float64, headers http.Header, httpResp **http.Response) []option.RequestOption {
	opts := []option.RequestOption{option.WithResponseInto(httpResp)}
	if temp != nil {
		opts = append(opts, option.WithJSONSet("temperature", *temp))
	}
	for name, vals := range headers {
		if len(vals) > 0 {
			opts = append(opts, option.WithHeader(name, vals[0]))
		}
	}
	return opts
}

func readJSONMessage(body io.Reader) (anthropic.Message, error) {
	raw, err := io.ReadAll(io.LimitReader(body, 32<<20))
	if err != nil {
		return anthropic.Message{}, err
	}
	var m anthropic.Message
	if err := json.Unmarshal(raw, &m); err != nil {
		return anthropic.Message{}, fmt.Errorf("router response: %w", err)
	}
	return m, nil
}

func xapiKeyMiddleware(initial string, keyFn func() string) option.Middleware {
	return func(req *http.Request, next option.MiddlewareNext) (*http.Response, error) {
		k := initial
		if keyFn != nil {
			k = keyFn()
		}
		req.Header.Del("Authorization")
		if k != "" {
			req.Header.Set("x-api-key", k)
		} else {
			req.Header.Del("x-api-key")
		}
		return next(req)
	}
}

// currentKey replaces the credential header the SDK built from the key given at
// construction with the current key. Only a header the request already carries
// is replaced, so a request with no credentials stays without.
func currentKey(f func() string) option.Middleware {
	return func(req *http.Request, next option.MiddlewareNext) (*http.Response, error) {
		if k := f(); k != "" {
			if req.Header.Get("Authorization") != "" {
				req.Header.Set("Authorization", "Bearer "+k)
			}
			if req.Header.Get("X-Api-Key") != "" {
				req.Header.Set("X-Api-Key", k)
			}
		}
		return next(req)
	}
}

func observe(o ResponseObserver) option.Middleware {
	return func(req *http.Request, next option.MiddlewareNext) (*http.Response, error) {
		model := requestModelFromContext(req.Context())
		if model == "" {
			model = requestModel(req)
		}
		resp, err := next(req)
		if err == nil && resp != nil {
			o(req.URL.Host, model, resp.Header)
		}
		return resp, err
	}
}

// requestModel extracts top-level "model" from a copy of the request body,
// stopping immediately once found instead of decoding the entire conversation.
func requestModel(req *http.Request) string {
	if req.GetBody == nil {
		return ""
	}
	body, err := req.GetBody()
	if err != nil {
		return ""
	}
	defer body.Close()
	dec := json.NewDecoder(body)
	tok, err := dec.Token()
	if err != nil {
		return ""
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return ""
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return ""
		}
		key, _ := keyTok.(string)
		if key == "model" {
			valTok, err := dec.Token()
			if err != nil {
				return ""
			}
			if s, ok := valTok.(string); ok {
				return s
			}
			return ""
		}
		if err := skipJSONValue(dec); err != nil {
			return ""
		}
	}
	return ""
}

func skipJSONValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	d, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	depth := 1
	for depth > 0 {
		t, err := dec.Token()
		if err != nil {
			if err == io.EOF {
				return io.ErrUnexpectedEOF
			}
			return err
		}
		if dd, ok := t.(json.Delim); ok {
			if dd == '{' || dd == '[' {
				depth++
			} else {
				depth--
			}
		}
	}
	_ = d
	return nil
}
