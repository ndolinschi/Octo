package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

type fakeModelClient struct {
	calls     int
	gotModels []string
	gotTemps  []*float64
	streamed  bool
}

func (f *fakeModelClient) CreateMessage(_ context.Context, params anthropic.MessageNewParams, temp *float64, _ http.Header) (anthropic.Message, http.Header, error) {
	f.calls++
	f.gotModels = append(f.gotModels, string(params.Model))
	f.gotTemps = append(f.gotTemps, temp)
	var m anthropic.Message
	_ = json.Unmarshal([]byte(`{"id":"m1","type":"message","role":"assistant","model":"wire-model","stop_reason":"end_turn","content":[{"type":"text","text":"create-ok"}],"usage":{"input_tokens":4,"output_tokens":2}}`), &m)
	return m, nil, nil
}

func (f *fakeModelClient) StreamMessage(_ context.Context, params anthropic.MessageNewParams, temp *float64, _ http.Header, onText, onThinking func(string)) (anthropic.Message, http.Header, error) {
	f.calls++
	f.streamed = true
	f.gotModels = append(f.gotModels, string(params.Model))
	f.gotTemps = append(f.gotTemps, temp)
	if onThinking != nil {
		onThinking("step 1")
		onThinking(" step 2")
	}
	if onText != nil {
		onText("stream")
		onText("-ok")
	}
	var m anthropic.Message
	_ = json.Unmarshal([]byte(`{"id":"m2","type":"message","role":"assistant","model":"wire-model","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"step 1 step 2","signature":"s"},{"type":"text","text":"stream-ok"}],"usage":{"input_tokens":5,"output_tokens":3}}`), &m)
	return m, nil, nil
}

type thinkingRecSink struct {
	recSink
	texts     []string
	thoughts  []string
	lastUsage Usage
}

func (s *thinkingRecSink) TextDelta(text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.texts = append(s.texts, text)
}

func (s *thinkingRecSink) ThinkingDelta(text string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.thoughts = append(s.thoughts, text)
}

func (s *thinkingRecSink) Usage(u Usage) {
	s.recSink.Usage(u)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastUsage = u
}

func TestLoop_PluggableModelClientAndRequestModel(t *testing.T) {
	fc := &fakeModelClient{}
	sink := &thinkingRecSink{}
	temp := 0.25
	loop := Loop{
		Client:       fc,
		Registry:     tools.NewRegistry(),
		Model:        "opencode:wire-model",
		RequestModel: "wire-model",
		Stream:       true,
		Temperature:  &temp,
		SessionID:    "s1",
		Sink:         sink,
	}
	res, err := loop.Run(context.Background(), []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))})
	if err != nil {
		t.Fatal(err)
	}
	if !fc.streamed || fc.calls != 1 {
		t.Fatalf("calls=%d streamed=%v", fc.calls, fc.streamed)
	}
	if !slices.Equal(fc.gotModels, []string{"wire-model"}) {
		t.Fatalf("wire models = %v, want [wire-model]", fc.gotModels)
	}
	if fc.gotTemps[0] == nil || *fc.gotTemps[0] != 0.25 {
		t.Fatalf("temp = %v, want 0.25", fc.gotTemps[0])
	}
	if res.Text != "stream-ok" || sink.lastUsage.Model != "opencode:wire-model" {
		t.Fatalf("res=%+v usage=%+v", res, sink.lastUsage)
	}
	if !slices.Equal(sink.thoughts, []string{"step 1", " step 2"}) {
		t.Fatalf("thoughts = %v", sink.thoughts)
	}
	if !slices.Equal(sink.texts, []string{"stream", "-ok"}) {
		t.Fatalf("texts = %v", sink.texts)
	}

	// Non-streaming CreateMessage path.
	fc2 := &fakeModelClient{}
	sink2 := &thinkingRecSink{}
	loop2 := Loop{
		Client:   fc2,
		Registry: tools.NewRegistry(),
		Model:    "direct-model",
		Stream:   false,
		Sink:     sink2,
	}
	res2, err := loop2.Run(context.Background(), []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))})
	if err != nil {
		t.Fatal(err)
	}
	if fc2.streamed || res2.Text != "create-ok" || !slices.Equal(fc2.gotModels, []string{"direct-model"}) {
		t.Fatalf("non-stream res=%+v models=%v", res2, fc2.gotModels)
	}
}
