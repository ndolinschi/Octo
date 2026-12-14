package anthropicclient_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
)

type seen struct {
	host, model, remaining string
}

func TestObserverSeesHostModelAndHeaders(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
	}{{"success", http.StatusOK}, {"rate limited", http.StatusTooManyRequests}} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("anthropic-ratelimit-requests-remaining", "41")
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				if tc.status == http.StatusOK {
					_, _ = w.Write([]byte(`{"id":"m","type":"message","role":"assistant","model":"x","content":[],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`))
					return
				}
				_, _ = w.Write([]byte(`{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`))
			}))
			defer srv.Close()
			u, err := url.Parse(srv.URL)
			if err != nil {
				t.Fatal(err)
			}

			var mu sync.Mutex
			var got []seen
			c := anthropicclient.New("k", srv.URL, "", anthropicclient.WithResponseObserver(func(host, model string, h http.Header) {
				mu.Lock()
				defer mu.Unlock()
				got = append(got, seen{host, model, h.Get("anthropic-ratelimit-requests-remaining")})
			}))
			_, _ = c.Messages.New(context.Background(), anthropic.MessageNewParams{
				Model: "claude-test", MaxTokens: 8, Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))},
			})
			mu.Lock()
			defer mu.Unlock()
			if len(got) == 0 {
				t.Fatal("observer not called")
			}
			want := seen{u.Host, "claude-test", "41"}
			if got[0] != want {
				t.Fatalf("observed %+v, want %+v", got[0], want)
			}
		})
	}
}

func TestObserverWithRequestModelContext(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"m","type":"message","role":"assistant","model":"x","content":[],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`))
	}))
	defer srv.Close()

	var gotModel string
	c := anthropicclient.New("k", srv.URL, "", anthropicclient.WithResponseObserver(func(_, model string, _ http.Header) {
		gotModel = model
	}))
	ctx := anthropicclient.WithRequestModel(context.Background(), "claude-ctx-fast")
	_, err := c.Messages.New(ctx, anthropic.MessageNewParams{
		Model: "claude-body", MaxTokens: 8, Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))},
	})
	if err != nil {
		t.Fatal(err)
	}
	if gotModel != "claude-ctx-fast" {
		t.Fatalf("observed model = %q, want claude-ctx-fast from context", gotModel)
	}
}

func TestXAPIKeyHeaderAndLiveSwap(t *testing.T) {
	var auths, xkeys []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auths = append(auths, r.Header.Get("Authorization"))
		xkeys = append(xkeys, r.Header.Get("X-Api-Key"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"m","type":"message","role":"assistant","model":"claude-opus-4-6","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}`))
	}))
	defer srv.Close()

	keys := config.NewKeySource("")
	c := anthropicclient.New("", srv.URL, "", anthropicclient.WithXAPIKey(), anthropicclient.WithKeyFunc(keys.Get))
	params := anthropic.MessageNewParams{
		Model: "claude-opus-4-6", MaxTokens: 8, Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))},
	}
	if _, _, err := c.CreateMessage(context.Background(), params, nil, nil); err != nil {
		t.Fatal(err)
	}
	keys.Set("zen-key-1")
	if _, _, err := c.CreateMessage(context.Background(), params, nil, nil); err != nil {
		t.Fatal(err)
	}
	keys.Set("zen-key-2")
	if _, _, err := c.CreateMessage(context.Background(), params, nil, nil); err != nil {
		t.Fatal(err)
	}
	if strings.Join(auths, ",") != ",," {
		t.Fatalf("unexpected Authorization headers: %q", auths)
	}
	if strings.Join(xkeys, ",") != ",zen-key-1,zen-key-2" {
		t.Fatalf("x-api-key headers = %q, want [,zen-key-1,zen-key-2]", xkeys)
	}
}

func TestClientAdapterStreamAndCompaction(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-octo-tier-hint") == "compact-test" {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("x-octo-trigger", "compact")
			_, _ = w.Write([]byte(`{"id":"c1","type":"message","role":"assistant","model":"x","stop_reason":"compaction","content":[{"type":"compaction","content":"summary"}],"usage":{"input_tokens":1,"output_tokens":1}}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: message_start\ndata: %s\n\n", `{"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"x","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":2,"output_tokens":0}}}`)
		fmt.Fprintf(w, "event: content_block_start\ndata: %s\n\n", `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}`)
		fmt.Fprintf(w, "event: content_block_delta\ndata: %s\n\n", `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}`)
		fmt.Fprintf(w, "event: content_block_stop\ndata: %s\n\n", `{"type":"content_block_stop","index":0}`)
		fmt.Fprintf(w, "event: content_block_start\ndata: %s\n\n", `{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`)
		fmt.Fprintf(w, "event: content_block_delta\ndata: %s\n\n", `{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}}`)
		fmt.Fprintf(w, "event: content_block_stop\ndata: %s\n\n", `{"type":"content_block_stop","index":1}`)
		fmt.Fprintf(w, "event: message_delta\ndata: %s\n\n", `{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}`)
		fmt.Fprintf(w, "event: message_stop\ndata: %s\n\n", `{"type":"message_stop"}`)
	}))
	defer srv.Close()

	c := anthropicclient.New("k", srv.URL, "")
	params := anthropic.MessageNewParams{
		Model: "m", MaxTokens: 16, Messages: []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hi"))},
	}
	var gotText, gotThink string
	msg, _, err := c.StreamMessage(context.Background(), params, nil, nil,
		func(s string) { gotText += s },
		func(s string) { gotThink += s },
	)
	if err != nil {
		t.Fatal(err)
	}
	if gotThink != "hmm" || gotText != "hello" || len(msg.Content) != 2 {
		t.Fatalf("stream got think=%q text=%q blocks=%d", gotThink, gotText, len(msg.Content))
	}

	hdr := http.Header{"x-octo-tier-hint": []string{"compact-test"}}
	cmsg, rhdr, err := c.StreamMessage(context.Background(), params, nil, hdr, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if rhdr.Get("x-octo-trigger") != "compact" || cmsg.StopReason != "compaction" {
		t.Fatalf("compaction hdr=%v msg=%+v", rhdr, cmsg)
	}
}
