// Package openaiclient provides a zero-dependency Go net/http + SSE client
// implementing agent.ModelClient for OpenAI Chat Completions (/chat/completions)
// and OpenAI Responses (/responses).
package openaiclient

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"
)

// WireMode selects which OpenAI endpoint family Client calls.
type WireMode string

const (
	// WireAuto chooses /responses for GPT/Codex/o-series models and
	// /chat/completions for all other models.
	WireAuto WireMode = "auto"
	// WireChat forces /chat/completions.
	WireChat WireMode = "chat"
	// WireResponses forces /responses.
	WireResponses WireMode = "responses"
)

// DefaultBaseURL is the fallback OpenAI API root when no base URL is configured.
const DefaultBaseURL = "https://api.openai.com/v1"

// ResponseObserver is told, for every HTTP response (including errors like 429),
// the host, requested model ID, and response headers. Callers must not retain
// or mutate header.
type ResponseObserver func(host, model string, header http.Header)

type options struct {
	observer   ResponseObserver
	key        func() string
	baseURLFn  func() string
	wire       WireMode
	httpClient *http.Client
	headers    http.Header
}

// Option customizes New.
type Option func(*options)

// WithResponseObserver reports each HTTP response's host, model, and headers.
func WithResponseObserver(o ResponseObserver) Option { return func(c *options) { c.observer = o } }

// WithKeyFunc supplies the Bearer API key dynamically on each request.
func WithKeyFunc(f func() string) Option { return func(c *options) { c.key = f } }

// WithBaseURLFunc supplies the base URL dynamically on each request.
func WithBaseURLFunc(f func() string) Option { return func(c *options) { c.baseURLFn = f } }

// WithWire sets the OpenAI wire mode (auto, chat, responses). Default is WireAuto.
func WithWire(w WireMode) Option { return func(c *options) { c.wire = w } }

// WithHTTPClient replaces the underlying HTTP client.
func WithHTTPClient(hc *http.Client) Option { return func(c *options) { c.httpClient = hc } }

// WithHeader adds a fixed default header sent on every request.
func WithHeader(k, v string) Option {
	return func(c *options) {
		if c.headers == nil {
			c.headers = http.Header{}
		}
		c.headers.Set(k, v)
	}
}

// Client talks to OpenAI Chat Completions and Responses APIs and implements
// agent.ModelClient.
type Client struct {
	apiKey     string
	baseURL    string
	opts       options
	httpClient *http.Client
}

// New constructs an OpenAI-compatible client for baseURL (default DefaultBaseURL).
func New(apiKey, baseURL string, opts ...Option) *Client {
	cfg := options{wire: WireAuto}
	for _, o := range opts {
		o(&cfg)
	}
	hc := cfg.httpClient
	if hc == nil {
		// No overall Client.Timeout so SSE streams are bounded by ctx rather than
		// cut mid-generation; ResponseHeaderTimeout protects stalled handshakes.
		hc = &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				ResponseHeaderTimeout: 60 * time.Second,
				IdleConnTimeout:       90 * time.Second,
			},
		}
	}
	return &Client{
		apiKey:     strings.TrimSpace(apiKey),
		baseURL:    strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		opts:       cfg,
		httpClient: hc,
	}
}

// IsClaudeModel reports whether model names an Anthropic Claude model.
func IsClaudeModel(model string) bool {
	base := modelBase(model)
	return strings.HasPrefix(base, "claude")
}

// IsResponsesModel reports whether model should route to OpenAI /responses
// (GPT / Codex / o-series reasoning models).
func IsResponsesModel(model string) bool {
	base := modelBase(model)
	return strings.HasPrefix(base, "gpt-") ||
		strings.HasPrefix(base, "gpt5") ||
		strings.Contains(base, "codex") ||
		base == "o1" || strings.HasPrefix(base, "o1-") ||
		base == "o3" || strings.HasPrefix(base, "o3-") ||
		base == "o4" || strings.HasPrefix(base, "o4-")
}

// SelectWire returns the effective WireMode for model under mode.
func SelectWire(model string, mode WireMode) WireMode {
	switch mode {
	case WireChat, WireResponses:
		return mode
	}
	if IsResponsesModel(model) {
		return WireResponses
	}
	return WireChat
}

func modelBase(model string) string {
	m := strings.ToLower(strings.TrimSpace(model))
	if _, after, ok := strings.Cut(m, "/"); ok {
		return after
	}
	return m
}

// CreateMessage executes a non-streaming request via /responses or /chat/completions.
func (c *Client) CreateMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header) (anthropic.Message, http.Header, error) {
	if SelectWire(string(params.Model), c.opts.wire) == WireResponses {
		return c.createResponses(ctx, params, temp, headers)
	}
	return c.createChat(ctx, params, temp, headers)
}

// StreamMessage executes a streaming SSE request via /responses or /chat/completions.
func (c *Client) StreamMessage(ctx context.Context, params anthropic.MessageNewParams, temp *float64, headers http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error) {
	if SelectWire(string(params.Model), c.opts.wire) == WireResponses {
		return c.streamResponses(ctx, params, temp, headers, onText, onThinking)
	}
	return c.streamChat(ctx, params, temp, headers, onText, onThinking)
}

func (c *Client) currentKey() string {
	if c.opts.key != nil {
		return strings.TrimSpace(c.opts.key())
	}
	return c.apiKey
}

func (c *Client) currentBaseURL() string {
	if c.opts.baseURLFn != nil {
		if u := strings.TrimRight(strings.TrimSpace(c.opts.baseURLFn()), "/"); u != "" {
			return u
		}
	}
	if c.baseURL != "" {
		return c.baseURL
	}
	return DefaultBaseURL
}

func (c *Client) doPost(ctx context.Context, pathSuffix, model string, payload any, stream bool, headers http.Header) (*http.Response, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encode openai request: %w", err)
	}
	endpoint := c.currentBaseURL() + pathSuffix
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	for k, vals := range c.opts.headers {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	for k, vals := range headers {
		if len(vals) > 0 {
			req.Header.Set(k, vals[0])
		}
	}
	if key := c.currentKey(); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if c.opts.observer != nil {
		c.opts.observer(req.URL.Host, model, resp.Header)
	}
	if resp.StatusCode >= 400 {
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return resp, parseAPIError(resp.StatusCode, resp.Header, raw)
	}
	return resp, nil
}

// APIError captures an HTTP or mid-stream error returned by an OpenAI endpoint.
type APIError struct {
	StatusCode int
	Type       string
	Code       string
	Message    string
	Header     http.Header
	Body       string
}

func (e *APIError) Error() string {
	var parts []string
	if e.StatusCode > 0 {
		parts = append(parts, fmt.Sprintf("HTTP %d", e.StatusCode))
	}
	if e.Code != "" {
		parts = append(parts, e.Code)
	} else if e.Type != "" {
		parts = append(parts, e.Type)
	}
	msg := strings.TrimSpace(e.Message)
	if msg == "" {
		msg = strings.TrimSpace(e.Body)
	}
	if msg != "" {
		parts = append(parts, msg)
	}
	if len(parts) == 0 {
		return "openai API error"
	}
	return "openai API: " + strings.Join(parts, ": ")
}

// HTTPStatusCode returns the HTTP status code so callers (such as agent.Loop's
// 402 budget check) can classify responses transport-agnostically.
func (e *APIError) HTTPStatusCode() int { return e.StatusCode }

// IsAuth reports whether the error reflects an invalid or missing API key.
func (e *APIError) IsAuth() bool {
	if e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden {
		return true
	}
	c := strings.ToLower(e.Code + " " + e.Type)
	for _, s := range []string{"invalid_api_key", "authentication", "unauthorized", "invalid_token"} {
		if strings.Contains(c, s) {
			return true
		}
	}
	m := strings.ToLower(e.Message)
	for _, s := range []string{"invalid api key", "incorrect api key", "unauthorized", "authentication failed"} {
		if strings.Contains(m, s) {
			return true
		}
	}
	return false
}

// IsQuota reports whether the error reflects an exhausted balance/quota.
func (e *APIError) IsQuota() bool {
	if e.StatusCode == http.StatusPaymentRequired {
		return true
	}
	c := strings.ToLower(e.Code + " " + e.Type)
	for _, s := range []string{"insufficient_quota", "billing_hard_limit", "quota_exceeded", "insufficient_credits"} {
		if strings.Contains(c, s) {
			return true
		}
	}
	m := strings.ToLower(e.Message)
	return strings.Contains(m, "exceeded your current quota") ||
		strings.Contains(m, "insufficient quota") ||
		strings.Contains(m, "insufficient credits") ||
		strings.Contains(m, "billing hard limit")
}

// IsRateLimit reports whether the error is a transient rate limit (429 without quota exhaustion).
func (e *APIError) IsRateLimit() bool {
	return e.StatusCode == http.StatusTooManyRequests && !e.IsQuota()
}

func parseAPIError(status int, hdr http.Header, raw []byte) *APIError {
	ae := &APIError{
		StatusCode: status,
		Header:     hdr,
		Body:       strings.TrimSpace(string(raw)),
	}
	var envelope struct {
		Error *struct {
			Message string `json:"message"`
			Type    string `json:"type"`
			Code    any    `json:"code"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &envelope) == nil {
		if envelope.Error != nil {
			ae.Message = envelope.Error.Message
			ae.Type = envelope.Error.Type
			if envelope.Error.Code != nil {
				ae.Code = fmt.Sprint(envelope.Error.Code)
			}
		} else if envelope.Message != "" {
			ae.Message = envelope.Message
		}
	}
	return ae
}

// readSSE parses Server-Sent Events lines from r, calling fn(eventName, data)
// for each complete frame. Returning stop=true stops iteration cleanly.
func readSSE(r io.Reader, fn func(eventName, data string) (stop bool, err error)) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var eventName string
	var dataLines []string
	flush := func() (bool, error) {
		if len(dataLines) == 0 {
			eventName = ""
			return false, nil
		}
		data := strings.Join(dataLines, "\n")
		ev := eventName
		eventName = ""
		dataLines = dataLines[:0]
		return fn(ev, data)
	}
	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			line = strings.TrimRight(line, "\r\n")
			switch {
			case line == "":
				stop, ferr := flush()
				if ferr != nil {
					return ferr
				}
				if stop {
					return nil
				}
			case strings.HasPrefix(line, ":"):
				// SSE comment / heartbeat
			case strings.HasPrefix(line, "event:"):
				eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			case strings.HasPrefix(line, "data:"):
				val := strings.TrimPrefix(line, "data:")
				if strings.HasPrefix(val, " ") {
					val = val[1:]
				}
				dataLines = append(dataLines, val)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if _, ferr := flush(); ferr != nil {
					return ferr
				}
				return nil
			}
			return err
		}
	}
}
