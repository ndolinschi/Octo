package acp_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
)

func TestCorruptNPXCacheDir(t *testing.T) {
	exactUserErr := "acp initialize: acp: connection closed: agent exited: exit status 190 (stderr: " +
		"npm error code ENOTEMPTY npm error syscall rename " +
		"npm error path /Users/ndolinschi/.npm/_npx/d820eb7d96bc2600/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64 " +
		"npm error dest /Users/ndolinschi/.npm/_npx/d820eb7d96bc2600/node_modules/@anthropic-ai/.claude-agent-sdk-darwin-arm64-47tnJ7xb " +
		"npm error errno -66 " +
		"npm error ENOTEMPTY: directory not empty, rename '/Users/ndolinschi/.npm/_npx/d820eb7d96bc2600/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64' -> '/Users/ndolinschi/.npm/_npx/d820eb7d96bc2600/node_modules/@anthropic-ai/.claude-agent-sdk-darwin-arm64-47tnJ7xb')"

	tests := []struct {
		name    string
		text    string
		wantDir string
		wantOK  bool
	}{
		{
			name:    "exact user ENOTEMPTY stderr",
			text:    exactUserErr,
			wantDir: "/Users/ndolinschi/.npm/_npx/d820eb7d96bc2600",
			wantOK:  true,
		},
		{
			name:    "path with spaces inside quotes",
			text:    "npm error code ENOENT npm error ENOENT: no such file or directory, open '/Users/My User/.npm/_npx/0123456789abcdef/package.json'",
			wantDir: "/Users/My User/.npm/_npx/0123456789abcdef",
			wantOK:  true,
		},
		{
			name:    "npm error path with spaces and no quotes",
			text:    "npm error code EEXIST npm error path /Users/My User/.npm/_npx/abcdef0123456789/node_modules/pkg npm error errno -17",
			wantDir: "/Users/My User/.npm/_npx/abcdef0123456789",
			wantOK:  true,
		},
		{
			name:    "ECOMPROMISED lock error",
			text:    "npm error code ECOMPROMISED npm error path /home/ci/.npm/_npx/1122334455667788/concurrency.lock",
			wantDir: "/home/ci/.npm/_npx/1122334455667788",
			wantOK:  true,
		},
		{
			name:    "Cannot find module unquoted",
			text:    "Error: Cannot find module /home/ci/.npm/_npx/fedcba9876543210/node_modules/foo/index.js",
			wantDir: "/home/ci/.npm/_npx/fedcba9876543210",
			wantOK:  true,
		},
		{
			name:   "network ECONNRESET not treated as cache corruption",
			text:   "npm error code ECONNRESET npm error path /Users/me/.npm/_npx/d820eb7d96bc2600/node_modules/x",
			wantOK: false,
		},
		{
			name:   "ENOTFOUND not treated as cache corruption",
			text:   "npm error code ENOTFOUND npm error path /Users/me/.npm/_npx/d820eb7d96bc2600",
			wantOK: false,
		},
		{
			name:   "E404 not treated as cache corruption",
			text:   "npm error code E404 npm error 404 Not Found /Users/me/.npm/_npx/d820eb7d96bc2600",
			wantOK: false,
		},
		{
			name:   "dotdot path traversal rejected",
			text:   "npm error code ENOTEMPTY npm error path /Users/me/.npm/sub/../_npx/d820eb7d96bc2600/node_modules/x",
			wantOK: false,
		},
		{
			name:   "non-16-hex dir rejected",
			text:   "npm error code ENOTEMPTY npm error path /Users/me/.npm/_npx/not-a-hex-hash/node_modules/x",
			wantOK: false,
		},
		{
			name:   "bare _npx without child hash rejected",
			text:   "npm error code ENOTEMPTY npm error path /Users/me/.npm/_npx",
			wantOK: false,
		},
		{
			name:   "relative path rejected",
			text:   "npm error code ENOTEMPTY npm error path .npm/_npx/d820eb7d96bc2600/node_modules/x",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := acp.CorruptNPXCacheDir(tc.text)
			if ok != tc.wantOK || got != tc.wantDir {
				t.Fatalf("CorruptNPXCacheDir = (%q, %v), want (%q, %v)", got, ok, tc.wantDir, tc.wantOK)
			}
		})
	}
}

func TestNPXStartupSerializesSamePackage(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	tmp := t.TempDir()
	lockDir := filepath.Join(tmp, "startup.lock")
	npxPath := filepath.Join(tmp, "npx")
	script := fmt.Sprintf(`#!/bin/sh
set -eu
if ! mkdir %q 2>/dev/null; then
  echo "concurrent npx startup collided" >&2
  exit 190
fi
sleep 0.15
rmdir %q
exec %q
`, lockDir, lockDir, os.Args[0])
	if err := os.WriteFile(npxPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	const workers = 3
	var wg sync.WaitGroup
	clients := make([]*acp.Client, workers)
	errs := make([]error, workers)
	for i := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			dir := t.TempDir()
			clients[i], errs[i] = acp.Start(ctx, acp.Spec{
				Command: npxPath,
				Args:    []string{"-y", "@agentclientprotocol/claude-agent-acp"},
				Env:     map[string]string{fakeacp.EnvChild: "1", "GORACE": "atexit_sleep_ms=0"},
				Dir:     dir,
				Name:    "claude-code",
			})
		}()
	}
	wg.Wait()
	for i, c := range clients {
		if errs[i] != nil {
			t.Fatalf("worker %d Start err = %v", i, errs[i])
		}
		defer c.Close()
	}

	// Verify a canceled waiter stops waiting promptly while lock is held.
	slowNPX := filepath.Join(tmp, "slow", "npx")
	if err := os.MkdirAll(filepath.Dir(slowNPX), 0o755); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(tmp, "slow.ready")
	slowScript := fmt.Sprintf(`#!/bin/sh
touch %q
while true; do sleep 1 & wait $!; done
`, ready)
	if err := os.WriteFile(slowNPX, []byte(slowScript), 0o755); err != nil {
		t.Fatal(err)
	}
	holderCtx, holderCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer holderCancel()
	holderDone := make(chan struct{})
	go func() {
		defer close(holderDone)
		_, _ = acp.Start(holderCtx, acp.Spec{Command: slowNPX, Args: []string{"-y", "slow-cancel-pkg"}, Dir: tmp, Name: "slow"})
	}()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	waitCtx, waitCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer waitCancel()
	_, waitErr := acp.Start(waitCtx, acp.Spec{Command: slowNPX, Args: []string{"-y", "slow-cancel-pkg"}, Dir: tmp, Name: "slow"})
	if !errors.Is(waitErr, context.DeadlineExceeded) {
		t.Fatalf("canceled waiter err = %v, want context.DeadlineExceeded", waitErr)
	}
	holderCancel()
	<-holderDone

	// All 3 live clients can still run prompts concurrently once initialized.
	var pwg sync.WaitGroup
	for i, c := range clients {
		pwg.Add(1)
		go func() {
			defer pwg.Done()
			h := newRec()
			stop, err := c.Run(context.Background(), t.TempDir(), fakeacp.MarkerEcho+" ok", h)
			if err != nil || stop != acp.StopEndTurn || !strings.Contains(h.text.String(), "ok") {
				t.Errorf("client %d Run = (%q, %v, %q)", i, stop, err, h.text.String())
			}
		}()
	}
	pwg.Wait()
}

func TestNPXCorruptCacheAutoCleansAndRetries(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	tmp := t.TempDir()
	cacheEntry := filepath.Join(tmp, ".npm", "_npx", "d820eb7d96bc2600")
	corruptSubdir := filepath.Join(cacheEntry, "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64")
	corruptTmp := filepath.Join(cacheEntry, "node_modules", "@anthropic-ai", ".claude-agent-sdk-darwin-arm64-47tnJ7xb")
	if err := os.MkdirAll(filepath.Join(corruptSubdir, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(corruptTmp, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	runsFile := filepath.Join(tmp, "runs")
	npxPath := filepath.Join(tmp, "npx")
	script := fmt.Sprintf(`#!/bin/sh
echo run >> %q
if [ -d %q ]; then
  echo "npm error code ENOTEMPTY" >&2
  echo "npm error syscall rename" >&2
  echo "npm error path %s" >&2
  echo "npm error dest %s" >&2
  echo "npm error errno -66" >&2
  echo "npm error ENOTEMPTY: directory not empty, rename '%s' -> '%s'" >&2
  exit 190
fi
exec %q
`, runsFile, cacheEntry, corruptSubdir, corruptTmp, corruptSubdir, corruptTmp, os.Args[0])
	if err := os.WriteFile(npxPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	c, err := acp.Start(ctx, acp.Spec{
		Command: npxPath,
		Args:    []string{"-y", "@agentclientprotocol/claude-agent-acp"},
		Env:     map[string]string{fakeacp.EnvChild: "1", "GORACE": "atexit_sleep_ms=0"},
		Dir:     tmp,
		Name:    "claude-code",
	})
	if err != nil {
		t.Fatalf("Start failed after cache recovery: %v", err)
	}
	defer c.Close()

	if _, err := os.Stat(cacheEntry); !os.IsNotExist(err) {
		t.Fatalf("damaged cache dir %q still exists (err=%v)", cacheEntry, err)
	}
	runsRaw, err := os.ReadFile(runsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(strings.Fields(string(runsRaw))); got != 2 {
		t.Fatalf("npx ran %d times, want 2 (%q)", got, string(runsRaw))
	}
}

func TestNPXCorruptCacheRefusesSymlink(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("uses sh symlinks")
	}
	tmp := t.TempDir()
	victim := filepath.Join(tmp, "victim")
	if err := os.MkdirAll(victim, 0o755); err != nil {
		t.Fatal(err)
	}
	victimFile := filepath.Join(victim, "keep.txt")
	if err := os.WriteFile(victimFile, []byte("precious"), 0o644); err != nil {
		t.Fatal(err)
	}
	npxDir := filepath.Join(tmp, ".npm", "_npx")
	if err := os.MkdirAll(npxDir, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(npxDir, "d820eb7d96bc2600")
	if err := os.Symlink(victim, link); err != nil {
		t.Fatal(err)
	}

	npxPath := filepath.Join(tmp, "npx")
	script := fmt.Sprintf(`#!/bin/sh
echo "npm error code ENOTEMPTY" >&2
echo "npm error ENOTEMPTY: directory not empty, rename '%s/node_modules/a' -> '%s/node_modules/b'" >&2
exit 190
`, link, link)
	if err := os.WriteFile(npxPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := acp.Start(ctx, acp.Spec{
		Command: npxPath,
		Args:    []string{"-y", "@agentclientprotocol/claude-agent-acp"},
		Dir:     tmp,
		Name:    "claude-code",
	})
	if err == nil {
		c.Close()
		t.Fatal("Start succeeded despite symlink failure")
	}
	if data, rerr := os.ReadFile(victimFile); rerr != nil || string(data) != "precious" {
		t.Fatalf("victim file was harmed: %v %q", rerr, string(data))
	}
}

func TestCloseAndWaitSendsSIGTERM(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("uses POSIX SIGTERM")
	}
	tmp := t.TempDir()
	marker := filepath.Join(tmp, "term.marker")
	agentScript := filepath.Join(tmp, "agent.sh")
	script := fmt.Sprintf(`#!/bin/sh
trap 'echo term > %q; exit 0' TERM
IFS= read -r _
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
while true; do
  sleep 1 &
  wait $!
done
`, marker)
	if err := os.WriteFile(agentScript, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := acp.Start(ctx, acp.Spec{Command: agentScript, Dir: tmp, Name: "sigterm-test"})
	if err != nil {
		t.Fatal(err)
	}
	pid := c.PID()
	c.Close()
	if alive(pid) {
		t.Fatal("agent process still alive after Close")
	}
	data, err := os.ReadFile(marker)
	if err != nil || strings.TrimSpace(string(data)) != "term" {
		t.Fatalf("marker = (%q, %v), want SIGTERM trap output", string(data), err)
	}
}
