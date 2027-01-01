package agentlogin_test

import (
	"context"
	"errors"
	"runtime"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/agentlogin"
)

func TestLoginParserOnPTYOutput(t *testing.T) {
	f := newFixture(t, `printf '%s\n' 'https://github.com/login/device' 'ABCD-1234'; read x`, agentlogin.Options{PollEvery: time.Hour})
	l, err := f.svc.Start(context.Background(), "cc@work", agentlogin.Request{Method: "script"})
	if err != nil {
		t.Fatal(err)
	}
	out, release, err := l.Session().Subscribe()
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	var prompts []agentlogin.Prompt
	deadline := time.After(3 * time.Second)
	for len(prompts) == 0 {
		select {
		case b, ok := <-out:
			if !ok {
				t.Fatal("output closed before prompt")
			}
			_, ps := l.Feed(b)
			prompts = append(prompts, ps...)
		case <-deadline:
			t.Fatalf("no prompts; got %d chunks", len(prompts))
		}
	}
	last := prompts[len(prompts)-1]
	if last.UserCode != "ABCD-1234" || last.URL != "https://github.com/login/device" {
		t.Fatalf("prompt = %+v", last)
	}
	_ = l.Session().WriteInput(context.Background(), []byte("\n"))
	wantDone(t, l)
}

func TestLoginManifestTimeoutKillsProcessGroup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh process group")
	}
	manifest := `{"name":"p","version":"1","agents":[
 {"id":"cc","label":"Claude Code","command":"sh","accounts":{"env":"CLAUDE_CONFIG_DIR"},
  "auth":{"probe":["sh","-c","test -f \"$CLAUDE_CONFIG_DIR/ok\""],"notLoggedInExit":[1],
   "login":[{"id":"script","label":"Script","args":["sh","-c","%SCRIPT%"],"timeoutSec":1}]}},
 {"id":"plain","label":"Plain","command":"sh"}]}`
	f := newFixtureWithManifest(t, manifest, `sleep 120`, agentlogin.Options{PollEvery: time.Hour, MaxLife: 10 * time.Minute})
	l, err := f.svc.Start(context.Background(), "cc@work", agentlogin.Request{Method: "script"})
	if err != nil {
		t.Fatal(err)
	}
	wantDone(t, l)
	if !l.Session().Finished() {
		t.Fatal("login did not finish")
	}
	info, err := l.Session().Exit(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if info.Reason != "login timed out" {
		t.Fatalf("exit reason = %q, want login timed out", info.Reason)
	}
}

func TestLoginCancelAndTimeout(t *testing.T) {
	long := newFixture(t, `sleep 120`, agentlogin.Options{PollEvery: time.Hour, MaxLife: 400 * time.Millisecond})
	l, err := long.svc.Start(context.Background(), "cc@work", agentlogin.Request{Method: "script"})
	if err != nil {
		t.Fatal(err)
	}
	wantDone(t, l)
	if !l.Session().Finished() {
		t.Fatal("timeout did not finish session")
	}

	fail := newFixture(t, `sleep 30`, agentlogin.Options{PollEvery: time.Hour})
	l2, err := fail.svc.Start(context.Background(), "cc@work", agentlogin.Request{Method: "script"})
	if err != nil {
		t.Fatal(err)
	}
	if err := fail.svc.Close("cc@work", l2.ID); err != nil {
		t.Fatal(err)
	}
	wantDone(t, l2)
}

func TestLoginCancelErrors(t *testing.T) {
	f := newFixture(t, `sleep 5`, agentlogin.Options{PollEvery: time.Hour})
	l, err := f.svc.Start(context.Background(), "cc@work", agentlogin.Request{Method: "script"})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Close("cc@work", l.ID); errors.Is(err, agentlogin.ErrNotFound) {
		t.Fatal(err)
	}
	wantDone(t, l)
}
