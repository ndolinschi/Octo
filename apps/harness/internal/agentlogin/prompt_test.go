package agentlogin_test

import (
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/agentlogin"
)

func TestStreamParserCopilotDeviceFlow(t *testing.T) {
	p := agentlogin.NewStreamParser("device_code")
	var prompts []agentlogin.Prompt
	out := ""
	feed := func(s string) {
		r, ps := p.Feed([]byte(s))
		out += string(r)
		prompts = append(prompts, ps...)
	}
	feed("First ! Visit https://github.com/login/device\r\n")
	feed("Enter code: ABCD-1234\r\n")
	if len(prompts) < 2 {
		t.Fatalf("prompts = %+v", prompts)
	}
	last := prompts[len(prompts)-1]
	if last.URL != "https://github.com/login/device" || last.UserCode != "ABCD-1234" {
		t.Fatalf("last prompt = %+v", last)
	}
	if strings.Contains(out, "ghp_") {
		t.Fatal("redactor leaked")
	}
}

func TestStreamParserGhAndGeneric(t *testing.T) {
	p := agentlogin.NewStreamParser("device_code")
	_, ps := p.Feed([]byte("Open https://github.com/login/device\n! Enter one-time code: WXYZ-9876\n"))
	if len(ps) != 1 {
		t.Fatalf("prompts = %+v", ps)
	}
	if ps[0].UserCode != "WXYZ-9876" {
		t.Fatalf("code = %q", ps[0].UserCode)
	}
}

func TestStreamParserBrowserOnly(t *testing.T) {
	p := agentlogin.NewStreamParser("browser")
	_, ps := p.Feed([]byte("Sign in at https://factory.ai/device\n"))
	if len(ps) != 1 || ps[0].Kind != "browser" || ps[0].URL == "" {
		t.Fatalf("prompt = %+v", ps)
	}
}

func TestRedactSecrets(t *testing.T) {
	p := agentlogin.NewStreamParser("")
	secret := "ghp_abcdefghijklmnopqrstuvwxyz1234567890ab"
	var out strings.Builder
	for _, b := range []byte("token " + secret + "\n") {
		if red, _ := p.Feed([]byte{b}); len(red) > 0 {
			out.Write(red)
		}
	}
	out.Write(p.Flush())
	got := out.String()
	if strings.Contains(got, "ghp_") {
		t.Fatalf("not redacted: %s", got)
	}
	if !strings.Contains(got, "[redacted]") {
		t.Fatal("expected placeholder")
	}
}

func TestStreamParserIgnoresUnrelatedHyphenatedIds(t *testing.T) {
	p := agentlogin.NewStreamParser("device_code")
	_, ps := p.Feed([]byte("ticket DEAD-BEEF updated 2026-12-31\n"))
	for _, pr := range ps {
		if pr.UserCode != "" {
			t.Fatalf("unexpected code prompt %+v", pr)
		}
	}
	_, ps = p.Feed([]byte("hash prefix ABCD-1234 suffix only\n"))
	for _, pr := range ps {
		if pr.UserCode != "" {
			t.Fatalf("unexpected code prompt %+v", pr)
		}
	}
}

func TestStreamParserDeviceCodeNeedsContext(t *testing.T) {
	p := agentlogin.NewStreamParser("device_code")
	feed := func(s string) []agentlogin.Prompt {
		r, ps := p.Feed([]byte(s))
		_ = r
		return ps
	}
	if ps := feed("Visit https://github.com/login/device then use ABCD-1234\n"); len(ps) == 0 || ps[len(ps)-1].UserCode != "ABCD-1234" {
		t.Fatalf("expected contextual code near URL, got %+v", ps)
	}
	if ps := feed("Enter code: WXYZ-9876\n"); len(ps) == 0 || ps[len(ps)-1].UserCode != "WXYZ-9876" {
		t.Fatalf("expected contextual code near keyword, got %+v", ps)
	}
}
