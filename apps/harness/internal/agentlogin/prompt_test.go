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
	red, _ := p.Feed([]byte("token ghp_abcdefghijklmnopqrstuvwxyz1234567890ab\n"))
	if strings.Contains(string(red), "ghp_") {
		t.Fatalf("not redacted: %s", red)
	}
	if !strings.Contains(string(red), "[redacted]") {
		t.Fatal("expected placeholder")
	}
}
