package openaiclient_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/openaiclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

func TestModelClassificationAndWireSelection(t *testing.T) {
	for _, tc := range []struct {
		model    string
		mode     openaiclient.WireMode
		isClaude bool
		isResp   bool
		wantWire openaiclient.WireMode
	}{
		{"claude-opus-4-6", openaiclient.WireAuto, true, false, openaiclient.WireChat},
		{"anthropic/claude-sonnet-4-5", openaiclient.WireAuto, true, false, openaiclient.WireChat},
		{"gpt-5.2", openaiclient.WireAuto, false, true, openaiclient.WireResponses},
		{"gpt-5.2-codex", openaiclient.WireAuto, false, true, openaiclient.WireResponses},
		{"openai/codex-mini", openaiclient.WireAuto, false, true, openaiclient.WireResponses},
		{"o3-mini", openaiclient.WireAuto, false, true, openaiclient.WireResponses},
		{"qwen3-coder", openaiclient.WireAuto, false, false, openaiclient.WireChat},
		{"deepseek-v3", openaiclient.WireAuto, false, false, openaiclient.WireChat},
		{"glm-4.7", openaiclient.WireAuto, false, false, openaiclient.WireChat},
		{"gpt-5.2", openaiclient.WireChat, false, true, openaiclient.WireChat},
		{"qwen3-coder", openaiclient.WireResponses, false, false, openaiclient.WireResponses},
	} {
		if got := openaiclient.IsClaudeModel(tc.model); got != tc.isClaude {
			t.Errorf("IsClaudeModel(%q) = %v, want %v", tc.model, got, tc.isClaude)
		}
		if got := openaiclient.IsResponsesModel(tc.model); got != tc.isResp {
			t.Errorf("IsResponsesModel(%q) = %v, want %v", tc.model, got, tc.isResp)
		}
		if got := openaiclient.SelectWire(tc.model, tc.mode); got != tc.wantWire {
			t.Errorf("SelectWire(%q, %q) = %q, want %q", tc.model, tc.mode, got, tc.wantWire)
		}
	}
}

func TestChatCompletionsCreateAndStreamWithToolsImagesAndReasoning(t *testing.T) {
	var seenBodies []map[string]any
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/chat/completions" {
			http.NotFound(w, r)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		seenBodies = append(seenBodies, body)
		turn := len(seenBodies)
		mu.Unlock()

		stream, _ := body["stream"].(bool)
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"id":"chatcmpl-1","model":"qwen3-coder",
				"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"done","reasoning_content":"pondered"}}],
				"usage":{"prompt_tokens":20,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":6}}
			}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if turn == 2 {
			// Streaming tool call + reasoning deltas.
			chunks := []string{
				`{"id":"c2","model":"qwen3-coder","choices":[{"delta":{"reasoning_content":"let me check"}}]}`,
				`{"id":"c2","model":"qwen3-coder","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_note","arguments":"{\"id\":"}}]}}]}`,
				`{"id":"c2","model":"qwen3-coder","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"n1\"}"}}]},"finish_reason":"tool_calls"}]}`,
				`{"id":"c2","model":"qwen3-coder","choices":[],"usage":{"prompt_tokens":30,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":5}}}`,
			}
			for _, c := range chunks {
				fmt.Fprintf(w, "data: %s\n\n", c)
			}
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		// Final streaming answer after tool result.
		chunks := []string{
			`{"id":"c3","model":"qwen3-coder","choices":[{"delta":{"content":"Note "}}]}`,
			`{"id":"c3","model":"qwen3-coder","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}`,
			`{"id":"c3","model":"qwen3-coder","choices":[],"usage":{"prompt_tokens":40,"completion_tokens":4}}`,
		}
		for _, c := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", c)
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	c := openaiclient.New("k-chat", srv.URL)
	temp := 0.1
	params := anthropic.MessageNewParams{
		Model:         "qwen3-coder",
		MaxTokens:     512,
		StopSequences: []string{"END"},
		System:        []anthropic.TextBlockParam{{Text: "Be concise."}},
		Tools: []anthropic.ToolUnionParam{{OfTool: &anthropic.ToolParam{
			Name:        "read_note",
			Description: anthropic.String("Read a note"),
			InputSchema: anthropic.ToolInputSchemaParam{
				Properties: map[string]any{"id": map[string]any{"type": "string"}},
				Required:   []string{"id"},
			},
		}}},
		Messages: []anthropic.MessageParam{
			anthropic.NewUserMessage(
				anthropic.NewTextBlock("Inspect image"),
				anthropic.NewImageBlockBase64("image/png", "AAAA"),
			),
		},
	}

	// 1. Non-streaming CreateMessage
	msg1, _, err := c.CreateMessage(context.Background(), params, &temp, nil)
	if err != nil {
		t.Fatal(err)
	}
	if msg1.StopReason != anthropic.StopReasonEndTurn || msg1.Usage.InputTokens != 14 || msg1.Usage.CacheReadInputTokens != 6 || msg1.Usage.OutputTokens != 5 {
		t.Fatalf("non-stream msg = %+v usage=%+v", msg1, msg1.Usage)
	}
	if len(msg1.Content) != 2 || msg1.Content[0].AsThinking().Thinking != "pondered" || msg1.Content[1].AsText().Text != "done" {
		t.Fatalf("blocks = %+v", msg1.Content)
	}

	// 2. Streaming tool call
	var think2, text2 strings.Builder
	msg2, _, err := c.StreamMessage(context.Background(), params, &temp, nil,
		func(s string) { text2.WriteString(s) },
		func(s string) { think2.WriteString(s) },
	)
	if err != nil {
		t.Fatal(err)
	}
	if think2.String() != "let me check" || msg2.StopReason != anthropic.StopReasonToolUse {
		t.Fatalf("stream tool call think=%q stop=%q", think2.String(), msg2.StopReason)
	}
	var tu anthropic.ToolUseBlock
	for _, blk := range msg2.Content {
		if b, ok := blk.AsAny().(anthropic.ToolUseBlock); ok {
			tu = b
		}
	}
	if tu.ID != "call_1" || tu.Name != "read_note" || string(tu.Input) != `{"id":"n1"}` {
		t.Fatalf("tool use = %+v input=%s", tu, string(tu.Input))
	}

	// 3. Round-trip assistant ToParam() + tool_result back into StreamMessage.
	params.Messages = append(params.Messages,
		msg2.ToParam(),
		anthropic.NewUserMessage(anthropic.NewToolResultBlock("call_1", "note body", false)),
	)
	var text3 strings.Builder
	msg3, _, err := c.StreamMessage(context.Background(), params, &temp, nil, func(s string) { text3.WriteString(s) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if text3.String() != "Note ok" || msg3.Content[0].AsText().Text != "Note ok" {
		t.Fatalf("turn 3 text = %q", text3.String())
	}

	// Verify translated payload on turn 3 had system, image_url, assistant tool_calls, and tool role message.
	mu.Lock()
	b3 := seenBodies[2]
	mu.Unlock()
	msgsRaw, _ := json.Marshal(b3["messages"])
	msgsStr := string(msgsRaw)
	for _, want := range []string{`"role":"system"`, `"image_url"`, `"data:image/png;base64,AAAA"`, `"tool_calls"`, `"role":"tool"`, `"tool_call_id":"call_1"`, `"note body"`} {
		if !strings.Contains(msgsStr, want) {
			t.Fatalf("translated chat messages missing %s: %s", want, msgsStr)
		}
	}
	if stopRaw, _ := json.Marshal(b3["stop"]); string(stopRaw) != `["END"]` {
		t.Fatalf("stop = %s", stopRaw)
	}
}

func TestResponsesCreateAndStreamWithToolsAndReasoning(t *testing.T) {
	var seenBodies []map[string]any
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/responses" {
			http.NotFound(w, r)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		seenBodies = append(seenBodies, body)
		n := len(seenBodies)
		mu.Unlock()

		if stream, _ := body["stream"].(bool); !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"id":"resp_1","model":"gpt-5.2-codex","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},
				"output":[
					{"type":"reasoning","summary":[{"type":"summary_text","text":"thinking"}]},
					{"type":"message","content":[{"type":"output_text","text":"partial"}]}
				],
				"usage":{"input_tokens":15,"output_tokens":9,"input_tokens_details":{"cached_tokens":5}}
			}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if n == 2 {
			events := []struct{ name, data string }{
				{"response.created", `{"type":"response.created","response":{"id":"resp_2","model":"gpt-5.2-codex"}}`},
				{"response.reasoning_summary_text.delta", `{"type":"response.reasoning_summary_text.delta","delta":"plan "}`},
				{"response.reasoning_summary_text.delta", `{"type":"response.reasoning_summary_text.delta","delta":"step"}`},
				{"response.output_item.added", `{"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_r1","name":"echo","arguments":""}}`},
				{"response.function_call_arguments.delta", `{"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"{\"msg\":\"hi\"}"}`},
				{"response.output_item.done", `{"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_r1","name":"echo","arguments":"{\"msg\":\"hi\"}"}}`},
				{"response.completed", `{"type":"response.completed","response":{"id":"resp_2","model":"gpt-5.2-codex","status":"completed","usage":{"input_tokens":20,"output_tokens":8,"input_tokens_details":{"cached_tokens":4}}}}`},
			}
			for _, ev := range events {
				fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.name, ev.data)
			}
			return
		}
		events := []struct{ name, data string }{
			{"response.output_text.delta", `{"type":"response.output_text.delta","delta":"All done"}`},
			{"response.completed", `{"type":"response.completed","response":{"id":"resp_3","model":"gpt-5.2-codex","status":"completed","usage":{"input_tokens":25,"output_tokens":3}}}`},
		}
		for _, ev := range events {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.name, ev.data)
		}
	}))
	defer srv.Close()

	c := openaiclient.New("k-resp", srv.URL)
	params := anthropic.MessageNewParams{
		Model:     "gpt-5.2-codex",
		MaxTokens: 256,
		System:    []anthropic.TextBlockParam{{Text: "System guide"}},
		Tools: []anthropic.ToolUnionParam{{OfTool: &anthropic.ToolParam{
			Name:        "echo",
			InputSchema: anthropic.ToolInputSchemaParam{Properties: map[string]any{"msg": map[string]any{"type": "string"}}},
		}}},
		Messages: []anthropic.MessageParam{
			anthropic.NewUserMessage(anthropic.NewTextBlock("run echo")),
		},
	}

	// 1. Non-stream incomplete -> max_tokens
	m1, _, err := c.CreateMessage(context.Background(), params, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if m1.StopReason != anthropic.StopReasonMaxTokens || m1.Usage.InputTokens != 10 || m1.Usage.CacheReadInputTokens != 5 {
		t.Fatalf("m1 stop=%q usage=%+v", m1.StopReason, m1.Usage)
	}

	// 2. Streaming function_call + reasoning
	var think, text strings.Builder
	m2, _, err := c.StreamMessage(context.Background(), params, nil, nil,
		func(s string) { text.WriteString(s) },
		func(s string) { think.WriteString(s) },
	)
	if err != nil {
		t.Fatal(err)
	}
	if think.String() != "plan step" || m2.StopReason != anthropic.StopReasonToolUse {
		t.Fatalf("m2 think=%q stop=%q", think.String(), m2.StopReason)
	}

	// 3. Round-trip with function_call_output
	params.Messages = append(params.Messages,
		m2.ToParam(),
		anthropic.NewUserMessage(anthropic.NewToolResultBlock("call_r1", "hi", false)),
	)
	var text3 strings.Builder
	m3, _, err := c.StreamMessage(context.Background(), params, nil, nil, func(s string) { text3.WriteString(s) }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if text3.String() != "All done" || m3.Usage.InputTokens != 25 {
		t.Fatalf("m3 text=%q usage=%+v", text3.String(), m3.Usage)
	}

	mu.Lock()
	b3 := seenBodies[2]
	mu.Unlock()
	if b3["instructions"] != "System guide" {
		t.Fatalf("instructions = %v", b3["instructions"])
	}
	inpRaw, _ := json.Marshal(b3["input"])
	for _, want := range []string{`"function_call"`, `"call_id":"call_r1"`, `"function_call_output"`, `"output":"hi"`} {
		if !strings.Contains(string(inpRaw), want) {
			t.Fatalf("responses input missing %s: %s", want, inpRaw)
		}
	}
}

func TestOpenAIClientErrorsObserverAndKeyRotation(t *testing.T) {
	var auths []string
	var obsHost, obsModel, obsRemain string
	var status int
	var errBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auths = append(auths, r.Header.Get("Authorization"))
		w.Header().Set("x-ratelimit-remaining-requests", "9")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(errBody))
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)

	keys := config.NewKeySource("key-one")
	c := openaiclient.New("", srv.URL,
		openaiclient.WithKeyFunc(keys.Get),
		openaiclient.WithResponseObserver(func(host, model string, h http.Header) {
			obsHost, obsModel, obsRemain = host, model, h.Get("x-ratelimit-remaining-requests")
		}),
	)
	params := anthropic.MessageNewParams{
		Model:     "deepseek-v3",
		MaxTokens: 16,
		Messages:  []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))},
	}

	// 401 auth error
	status = http.StatusUnauthorized
	errBody = `{"error":{"message":"Incorrect API key","type":"invalid_request_error","code":"invalid_api_key"}}`
	_, _, err := c.CreateMessage(context.Background(), params, nil, nil)
	var ae *openaiclient.APIError
	if !errors.As(err, &ae) || !ae.IsAuth() || ae.HTTPStatusCode() != 401 {
		t.Fatalf("401 err = %v", err)
	}
	if obsHost != u.Host || obsModel != "deepseek-v3" || obsRemain != "9" {
		t.Fatalf("observer = (%q, %q, %q)", obsHost, obsModel, obsRemain)
	}

	// Rotate key + 429 transient rate limit
	keys.Set("key-two")
	status = http.StatusTooManyRequests
	errBody = `{"error":{"message":"Rate limit reached","type":"rate_limit_error","code":"rate_limit_exceeded"}}`
	_, _, err = c.CreateMessage(context.Background(), params, nil, nil)
	if !errors.As(err, &ae) || !ae.IsRateLimit() || ae.IsQuota() {
		t.Fatalf("429 rate limit err = %v", err)
	}

	// 429 quota exhaustion
	errBody = `{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}`
	_, _, err = c.CreateMessage(context.Background(), params, nil, nil)
	if !errors.As(err, &ae) || !ae.IsQuota() || ae.IsRateLimit() {
		t.Fatalf("429 quota err = %v", err)
	}

	// 402 payment required
	status = http.StatusPaymentRequired
	errBody = `{"error":{"message":"Insufficient credits"}}`
	_, _, err = c.CreateMessage(context.Background(), params, nil, nil)
	if !errors.As(err, &ae) || ae.HTTPStatusCode() != 402 || !ae.IsQuota() {
		t.Fatalf("402 err = %v", err)
	}

	if !slices.Equal(auths, []string{"Bearer key-one", "Bearer key-two", "Bearer key-two", "Bearer key-two"}) {
		t.Fatalf("Authorization headers = %v", auths)
	}
}

func TestOpenAIClientWithAgentLoopEndToEnd(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "text/event-stream")
		if calls == 1 {
			fmt.Fprint(w, "data: {\"id\":\"c1\",\"model\":\"glm-4.7\",\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\",\"type\":\"function\",\"function\":{\"name\":\"ping\",\"arguments\":\"{\\\"v\\\":\\\"pong\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		fmt.Fprint(w, "data: {\"id\":\"c2\",\"model\":\"glm-4.7\",\"choices\":[{\"delta\":{\"content\":\"result: pong\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":3}}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	reg := tools.NewRegistry()
	if err := reg.Register(tools.Def{
		Name:        "ping",
		Description: "Echo v",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"v":{"type":"string"}}}`),
		Handle: func(_ context.Context, raw json.RawMessage) (string, bool, error) {
			var in struct{ V string }
			_ = json.Unmarshal(raw, &in)
			return "got:" + in.V, false, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	sink := &loopTestSink{}
	loop := agent.Loop{
		Client:       openaiclient.New("k", srv.URL),
		Registry:     reg,
		Model:        "opencode:glm-4.7",
		RequestModel: "glm-4.7",
		Stream:       true,
		SessionID:    "s1",
		Sink:         sink,
	}
	res, err := loop.Run(context.Background(), []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("ping"))})
	if err != nil {
		t.Fatal(err)
	}
	if res.Text != "result: pong" || !slices.Equal(sink.tools, []string{"ping"}) || calls != 2 {
		t.Fatalf("res=%+v tools=%v calls=%d", res, sink.tools, calls)
	}
}

type loopTestSink struct {
	tools []string
}

func (*loopTestSink) Message(context.Context, string, anthropic.MessageParam) error { return nil }
func (*loopTestSink) TextDelta(string)                                              {}
func (s *loopTestSink) ToolStarted(_, name string)                                  { s.tools = append(s.tools, name) }
func (*loopTestSink) ToolFinished(string, bool)                                     {}
func (*loopTestSink) Usage(agent.Usage)                                             {}
