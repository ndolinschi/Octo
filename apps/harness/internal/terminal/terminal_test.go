package terminal

import (
	"context"
	"errors"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

func readUntil(t *testing.T, ch <-chan []byte, needle string, timeout time.Duration) string {
	t.Helper()
	var buf strings.Builder
	deadline := time.After(timeout)
	for {
		select {
		case chunk, ok := <-ch:
			if !ok {
				t.Fatalf("channel closed before seeing %q; got %q", needle, buf.String())
			}
			buf.Write(chunk)
			if strings.Contains(buf.String(), needle) {
				return buf.String()
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %q; got %q", needle, buf.String())
		}
	}
}

func TestInteractivePTYResizeReplayAndExit(t *testing.T) {
	ctx := context.Background()
	mgr := NewManager(Options{MaxPerProject: 2, IdleTimeout: 10 * time.Second})
	defer func() { _ = mgr.Shutdown(ctx) }()

	sess, err := mgr.Start(ctx, "prj_1", Spec{
		Command: "/bin/sh",
		Dir:     t.TempDir(),
		Cols:    90,
		Rows:    28,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	ch, release, err := sess.Subscribe()
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	if err := sess.WriteInput(ctx, []byte("tty; test -t 0 && echo IS_A_TTY; echo R\"\"EADY_ONE\n")); err != nil {
		t.Fatalf("WriteInput: %v", err)
	}
	out := readUntil(t, ch, "READY_ONE", 5*time.Second)
	hasTTY := strings.Contains(out, "IS_A_TTY")
	hasDev := strings.Contains(out, "/dev/pts/") || strings.Contains(out, "/dev/tty")
	if !hasTTY || !hasDev {
		t.Fatalf("expected interactive TTY in output, got %q", out)
	}

	// PTY SIGWINCH can lag on macOS CI; poll until stty reports the new geometry (re-issue ioctl while waiting).
	wantSize := "43 132"
	resizeWait := 5 * time.Second
	if runtime.GOOS == "darwin" {
		resizeWait = 20 * time.Second
	}
	deadline := time.After(resizeWait)
	var sizeOut string
	for {
		if err := sess.Resize(132, 43); err != nil {
			t.Fatalf("Resize: %v", err)
		}
		if err := sess.WriteInput(ctx, []byte("stty size; echo S\"\"IZE_DONE\n")); err != nil {
			t.Fatalf("WriteInput stty: %v", err)
		}
		sizeOut = readUntil(t, ch, "SIZE_DONE", 2*time.Second)
		if strings.Contains(sizeOut, wantSize) {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("expected resized dimensions %q in stty output, got %q", wantSize, sizeOut)
		case <-time.After(50 * time.Millisecond):
		}
	}

	// Re-subscribing after release replays recent scrollback.
	release()
	ch2, release2, err := sess.Subscribe()
	if err != nil {
		t.Fatalf("re-Subscribe: %v", err)
	}
	defer release2()
	replayOut := readUntil(t, ch2, "SIZE_DONE", 2*time.Second)
	if !strings.Contains(replayOut, "READY_ONE") {
		t.Fatalf("expected replay buffer to include earlier output, got %q", replayOut)
	}

	// Graceful exit via shell command.
	if err := sess.WriteInput(ctx, []byte("exit 0\n")); err != nil {
		t.Fatalf("WriteInput exit: %v", err)
	}
	exitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	info, err := sess.Exit(exitCtx)
	if err != nil {
		t.Fatalf("Exit: %v", err)
	}
	if info.Code != 0 {
		t.Fatalf("expected exit code 0, got %+v", info)
	}
}

func TestMaxPerProjectAndClose(t *testing.T) {
	ctx := context.Background()
	mgr := NewManager(Options{MaxPerProject: 1, IdleTimeout: 10 * time.Second})
	defer func() { _ = mgr.Shutdown(ctx) }()

	s1, err := mgr.Start(ctx, "prj_limit", Spec{Command: "/bin/sh", Dir: t.TempDir()})
	if err != nil {
		t.Fatalf("Start s1: %v", err)
	}
	if _, err := mgr.Start(ctx, "prj_limit", Spec{Command: "/bin/sh", Dir: t.TempDir()}); !errors.Is(err, ErrTooManySessions) {
		t.Fatalf("expected ErrTooManySessions, got %v", err)
	}
	if list := mgr.ListProject("prj_limit"); len(list) != 1 || list[0].ID != s1.ID {
		t.Fatalf("unexpected ListProject: %+v", list)
	}
	if err := mgr.Close("prj_limit", s1.ID); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := mgr.Get("prj_limit", s1.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after Close, got %v", err)
	}
}

func TestNormalExitCleansUpSessionAndLedger(t *testing.T) {
	ctx := context.Background()
	ledgerDir := t.TempDir()
	ledger := proctree.OpenLedger(ledgerDir)
	mgr := NewManager(Options{
		MaxPerProject: 2,
		IdleTimeout:   60 * time.Millisecond,
		Children:      ledger,
	})
	defer func() { _ = mgr.Shutdown(ctx) }()

	sess, err := mgr.Start(ctx, "prj_exit", Spec{
		Command: "/bin/sh",
		Args:    []string{"-c", "echo bye; exit 0"},
		Dir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	ch, release, err := sess.Subscribe()
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	for range ch {
	}
	release()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := mgr.Get("prj_exit", sess.ID); errors.Is(err, ErrNotFound) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := mgr.Get("prj_exit", sess.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("exited session leaked in Manager: err=%v", err)
	}
	if got := proctree.OpenLedger(ledgerDir).Reap(time.Second); len(got) != 0 {
		t.Fatalf("exited session leaked in proctree.Ledger: %v", got)
	}
}

func TestReplayCompactsInPlace(t *testing.T) {
	s := &Session{}
	// Fill past replayCap so backing capacity stabilizes.
	chunkA := []byte(strings.Repeat("a", 16<<10))
	for range 5 {
		s.deliver(chunkA)
	}
	if len(s.replay) != replayCap {
		t.Fatalf("len(replay) = %d, want %d", len(s.replay), replayCap)
	}
	basePtr := &s.replay[0]
	baseCap := cap(s.replay)

	// Subsequent chunks past replayCap must reuse the existing backing array.
	chunkB := []byte(strings.Repeat("b", 8<<10))
	for range 10 {
		s.deliver(chunkB)
		if len(s.replay) != replayCap {
			t.Fatalf("len(replay) = %d, want %d", len(s.replay), replayCap)
		}
		if &s.replay[0] != basePtr || cap(s.replay) != baseCap {
			t.Fatalf("replay reallocated: cap %d -> %d", baseCap, cap(s.replay))
		}
	}
	if got := string(s.replay); got != strings.Repeat("b", replayCap) {
		t.Fatalf("replay tail mismatch after compaction")
	}

	// Oversized single chunk (>= replayCap) keeps exact tail without growing cap.
	huge := append([]byte(strings.Repeat("x", replayCap)), []byte(strings.Repeat("z", replayCap))...)
	s.deliver(huge)
	if len(s.replay) != replayCap || cap(s.replay) != baseCap {
		t.Fatalf("huge chunk changed replay len=%d cap=%d (want len=%d cap=%d)", len(s.replay), cap(s.replay), replayCap, baseCap)
	}
	if got := string(s.replay); got != strings.Repeat("z", replayCap) {
		t.Fatalf("huge chunk tail mismatch")
	}
}
