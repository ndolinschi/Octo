package computer

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNewLocalWorkspaceBackendLayout(t *testing.T) {
	if _, err := NewLocalWorkspaceBackend(""); err == nil {
		t.Fatal("expected error for empty dataDir")
	}

	dataDir := t.TempDir()
	b, err := NewLocalWorkspaceBackend(dataDir)
	if err != nil {
		t.Fatalf("NewLocalWorkspaceBackend: %v", err)
	}

	if got := b.Kind(); got != KindLocalWorkspace {
		t.Fatalf("Kind() = %q, want %q", got, KindLocalWorkspace)
	}
	wantRoot := filepath.Join(dataDir, "bots", "workspace")
	if got := b.WorkspaceRoot(); got != wantRoot {
		t.Fatalf("WorkspaceRoot() = %q, want %q", got, wantRoot)
	}
	if got := b.SharedDir(); got != filepath.Join(wantRoot, "shared") {
		t.Fatalf("SharedDir() = %q", got)
	}
	if got := b.BotDir("octo-bot"); got != filepath.Join(wantRoot, "bots", "octo-bot") {
		t.Fatalf("BotDir(octo-bot) = %q", got)
	}
	for _, badSlug := range []string{"", ".", "..", "../etc", "a/b", "a\\b", ".hidden", "-dash"} {
		if got := b.BotDir(badSlug); got != "" {
			t.Fatalf("BotDir(%q) = %q, want empty string", badSlug, got)
		}
	}

	for _, dir := range []string{
		wantRoot,
		filepath.Join(wantRoot, "shared"),
		filepath.Join(wantRoot, "tmp"),
		filepath.Join(wantRoot, "bots"),
	} {
		fi, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("stat %s: %v", dir, err)
		}
		if !fi.IsDir() {
			t.Fatalf("%s is not a directory", dir)
		}
		if perm := fi.Mode().Perm(); perm != 0o700 {
			t.Fatalf("%s perm = %o, want 0700", dir, perm)
		}
	}
}

func TestResolvePathConfinement(t *testing.T) {
	base := t.TempDir()
	dataDir := filepath.Join(base, "data")
	outsideDir := filepath.Join(base, "outside")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	b, err := NewLocalWorkspaceBackend(dataDir)
	if err != nil {
		t.Fatalf("NewLocalWorkspaceBackend: %v", err)
	}

	// Sibling directory sharing the workspace path prefix (e.g., workspace-evil).
	prefixSibling := b.WorkspaceRoot() + "-evil"
	if err := os.MkdirAll(prefixSibling, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(prefixSibling, "leak.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Create valid files and symlinks (both safe internal and malicious external).
	insideFile := filepath.Join(b.SharedDir(), "notes.md")
	if err := os.WriteFile(insideFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(insideFile, filepath.Join(b.SharedDir(), "internal-link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(b.SharedDir(), "escape-file.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(b.WorkspaceRoot(), "bots", "escape-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outsideDir, "does-not-exist"), filepath.Join(b.SharedDir(), "dangling-escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(prefixSibling, filepath.Join(b.SharedDir(), "prefix-escape")); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name    string
		rel     string
		wantOK  bool
		wantRel string
	}{
		{name: "workspace root dot", rel: ".", wantOK: true, wantRel: ""},
		{name: "existing shared file", rel: "shared/notes.md", wantOK: true, wantRel: filepath.Join("shared", "notes.md")},
		{name: "nonexistent nested file", rel: "bots/octo-bot/reports/qa.md", wantOK: true, wantRel: filepath.Join("bots", "octo-bot", "reports", "qa.md")},
		{name: "internal symlink", rel: "shared/internal-link.md", wantOK: true, wantRel: filepath.Join("shared", "internal-link.md")},
		{name: "empty path", rel: "", wantOK: false},
		{name: "whitespace-only path", rel: "   \t ", wantOK: false},
		{name: "dotdot alone", rel: "..", wantOK: false},
		{name: "dotdot prefix", rel: "../outside/secret.txt", wantOK: false},
		{name: "nested dotdot escape", rel: "shared/../../outside/secret.txt", wantOK: false},
		{name: "mid-path dotdot", rel: "shared/../bots/foo.txt", wantOK: false},
		{name: "backslash dotdot", rel: `shared\..\outside`, wantOK: false},
		{name: "absolute unix path", rel: "/etc/passwd", wantOK: false},
		{name: "leading slash", rel: "/shared/notes.md", wantOK: false},
		{name: "leading backslash", rel: `\shared\notes.md`, wantOK: false},
		{name: "workspace root absolute", rel: b.WorkspaceRoot(), wantOK: false},
		{name: "nul byte in path", rel: "shared/notes\x00.md", wantOK: false},
		{name: "nul byte alone", rel: "\x00", wantOK: false},
		{name: "symlink to outside file", rel: "shared/escape-file.txt", wantOK: false},
		{name: "symlink dir to outside existing file", rel: "bots/escape-dir/secret.txt", wantOK: false},
		{name: "symlink dir write-through nonexistent file", rel: "bots/escape-dir/new-file.txt", wantOK: false},
		{name: "dangling symlink outside workspace", rel: "shared/dangling-escape", wantOK: false},
		{name: "dangling symlink child", rel: "shared/dangling-escape/child.txt", wantOK: false},
		{name: "prefix collision sibling symlink", rel: "shared/prefix-escape/leak.txt", wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := b.ResolvePath(tc.rel)
			if tc.wantOK {
				if err != nil {
					t.Fatalf("ResolvePath(%q) unexpected error: %v", tc.rel, err)
				}
				want := b.WorkspaceRoot()
				if tc.wantRel != "" {
					want = filepath.Join(want, tc.wantRel)
				}
				if got != want {
					t.Fatalf("ResolvePath(%q) = %q, want %q", tc.rel, got, want)
				}
				return
			}
			if err == nil {
				t.Fatalf("ResolvePath(%q) = %q, expected error", tc.rel, got)
			}
			if !errors.Is(err, ErrInvalidPath) {
				t.Fatalf("ResolvePath(%q) error = %v, want ErrInvalidPath", tc.rel, err)
			}
		})
	}
}

func TestEnsureReady(t *testing.T) {
	b, err := NewLocalWorkspaceBackend(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	if err := b.EnsureReady(ctx, ""); err != nil {
		t.Fatalf("EnsureReady empty slug: %v", err)
	}
	if err := b.EnsureReady(ctx, "octo-bot"); err != nil {
		t.Fatalf("EnsureReady valid slug: %v", err)
	}
	fi, err := os.Stat(b.BotDir("octo-bot"))
	if err != nil || !fi.IsDir() || fi.Mode().Perm() != 0o700 {
		t.Fatalf("bot dir stat = %v, err = %v", fi, err)
	}

	invalidSlugs := []string{".", "..", "../escape", "a/b", `a\b`, ".hidden", "-leading", "has space", "bad\x00slug"}
	for _, slug := range invalidSlugs {
		t.Run("invalid_"+strings.ReplaceAll(slug, "\x00", "NUL"), func(t *testing.T) {
			err := b.EnsureReady(ctx, slug)
			if !errors.Is(err, ErrInvalidSlug) {
				t.Fatalf("EnsureReady(%q) = %v, want ErrInvalidSlug", slug, err)
			}
		})
	}

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := b.EnsureReady(canceled, "octo-bot"); !errors.Is(err, context.Canceled) {
		t.Fatalf("EnsureReady canceled = %v, want context.Canceled", err)
	}
}

func TestMarkActiveConcurrentRefcounting(t *testing.T) {
	fixedNow := time.Date(2026, 11, 30, 10, 12, 0, 0, time.UTC)
	b, err := NewLocalWorkspaceBackend(t.TempDir(), WithClock(func() time.Time { return fixedNow }))
	if err != nil {
		t.Fatal(err)
	}

	// Empty bot ID is a safe no-op.
	noop := b.MarkActive("")
	noop()
	st, err := b.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.State != StateIdle || len(st.ActiveBots) != 0 {
		t.Fatalf("after empty MarkActive: %+v", st)
	}

	// Overlapping holds on the same bot and idempotent double release.
	relA1 := b.MarkActive("bot_a")
	relA2 := b.MarkActive("bot_a")
	relB := b.MarkActive("bot_b")

	st, err = b.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.State != StateActive {
		t.Fatalf("state = %q, want %q", st.State, StateActive)
	}
	if !slices.Equal(st.ActiveBots, []string{"bot_a", "bot_b"}) {
		t.Fatalf("ActiveBots = %v, want [bot_a bot_b]", st.ActiveBots)
	}
	if st.LastActiveAt != "2026-11-30T10:12:00Z" {
		t.Fatalf("LastActiveAt = %q, want 2026-11-30T10:12:00Z", st.LastActiveAt)
	}

	// Calling relA1 twice must NOT release relA2's hold.
	relA1()
	relA1()
	st, _ = b.Status(context.Background())
	if !slices.Equal(st.ActiveBots, []string{"bot_a", "bot_b"}) {
		t.Fatalf("after double relA1, ActiveBots = %v, want [bot_a bot_b]", st.ActiveBots)
	}

	relB()
	st, _ = b.Status(context.Background())
	if !slices.Equal(st.ActiveBots, []string{"bot_a"}) || st.State != StateActive {
		t.Fatalf("after relB: state=%q active=%v", st.State, st.ActiveBots)
	}

	relA2()
	st, _ = b.Status(context.Background())
	if st.State != StateIdle || len(st.ActiveBots) != 0 {
		t.Fatalf("after all released: state=%q active=%v", st.State, st.ActiveBots)
	}

	// Stress test concurrent MarkActive / release across goroutines under -race.
	var wg sync.WaitGroup
	botIDs := []string{"bot_1", "bot_2", "bot_3", "bot_4"}
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				release := b.MarkActive(botIDs[(idx+i)%len(botIDs)])
				if i%5 == 0 {
					_, _ = b.Status(context.Background())
				}
				release()
				release() // idempotent under concurrency
			}
		}(g)
	}
	wg.Wait()

	st, err = b.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.State != StateIdle || len(st.ActiveBots) != 0 {
		t.Fatalf("after concurrent stress: state=%q active=%v", st.State, st.ActiveBots)
	}
}

func TestWakeTransitionsAndCallbacks(t *testing.T) {
	fixedNow := time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC)
	b, err := NewLocalWorkspaceBackend(t.TempDir(), WithClock(func() time.Time { return fixedNow }))
	if err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var states []State
	b.SetOnStatus(func(s Status) {
		// Re-entering backend methods inside callback verifies the mutex is NOT held.
		_ = b.WorkspaceRoot()
		if s.State == StateWaking {
			b.SetOnStatus(func(s2 Status) {
				mu.Lock()
				states = append(states, s2.State)
				mu.Unlock()
			})
		}
		mu.Lock()
		states = append(states, s.State)
		mu.Unlock()
	})

	// Remove tmp dir externally and confirm Wake recreates base dirs.
	if err := os.RemoveAll(filepath.Join(b.WorkspaceRoot(), "tmp")); err != nil {
		t.Fatal(err)
	}

	st, err := b.Wake(context.Background())
	if err != nil {
		t.Fatalf("Wake: %v", err)
	}
	if st.State != StateIdle {
		t.Fatalf("Wake final state = %q, want %q", st.State, StateIdle)
	}
	if st.LastActiveAt != "2026-11-30T11:00:00Z" {
		t.Fatalf("LastActiveAt = %q", st.LastActiveAt)
	}
	if _, err := os.Stat(filepath.Join(b.WorkspaceRoot(), "tmp")); err != nil {
		t.Fatalf("Wake did not recreate tmp dir: %v", err)
	}

	mu.Lock()
	gotStates := slices.Clone(states)
	mu.Unlock()
	if !slices.Equal(gotStates, []State{StateWaking, StateIdle}) {
		t.Fatalf("observed Wake states = %v, want [waking idle]", gotStates)
	}

	// If a bot is active when Wake completes, state ends in active.
	mu.Lock()
	states = nil
	mu.Unlock()
	b.SetOnStatus(func(s Status) {
		mu.Lock()
		states = append(states, s.State)
		mu.Unlock()
	})

	rel := b.MarkActive("bot_hub")
	defer rel()
	st, err = b.Wake(context.Background())
	if err != nil {
		t.Fatalf("Wake while active: %v", err)
	}
	if st.State != StateActive {
		t.Fatalf("Wake while active state = %q, want %q", st.State, StateActive)
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := b.Wake(canceled); !errors.Is(err, context.Canceled) {
		t.Fatalf("Wake canceled = %v, want context.Canceled", err)
	}
}

func TestResetTempPreservesSharedAndBots(t *testing.T) {
	b, err := NewLocalWorkspaceBackend(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := b.EnsureReady(ctx, "octo-bot"); err != nil {
		t.Fatal(err)
	}

	sharedFile := filepath.Join(b.SharedDir(), "keep.txt")
	botFile := filepath.Join(b.BotDir("octo-bot"), "report.md")
	tmpFile := filepath.Join(b.WorkspaceRoot(), "tmp", "nested", "scratch.bin")

	if err := os.WriteFile(sharedFile, []byte("shared-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(botFile, []byte("bot-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(tmpFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmpFile, make([]byte, 4096), 0o600); err != nil {
		t.Fatal(err)
	}

	var notified atomic.Int32
	b.SetOnStatus(func(s Status) {
		notified.Add(1)
	})

	if err := b.ResetTemp(ctx); err != nil {
		t.Fatalf("ResetTemp: %v", err)
	}
	if notified.Load() == 0 {
		t.Fatal("expected ResetTemp to emit status callback")
	}

	if _, err := os.Stat(tmpFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("tmp file should be removed, err = %v", err)
	}
	fi, err := os.Stat(filepath.Join(b.WorkspaceRoot(), "tmp"))
	if err != nil || !fi.IsDir() || fi.Mode().Perm() != 0o700 {
		t.Fatalf("recreated tmp stat = %v, err = %v", fi, err)
	}
	if got, err := os.ReadFile(sharedFile); err != nil || string(got) != "shared-data" {
		t.Fatalf("shared file altered: %q, err=%v", got, err)
	}
	if got, err := os.ReadFile(botFile); err != nil || string(got) != "bot-data" {
		t.Fatalf("bot file altered: %q, err=%v", got, err)
	}

	// Even if tmp is maliciously replaced with a symlink to shared/, ResetTemp must NOT delete shared/.
	tmpDir := filepath.Join(b.WorkspaceRoot(), "tmp")
	if err := os.RemoveAll(tmpDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(b.SharedDir(), tmpDir); err != nil {
		t.Fatal(err)
	}
	if err := b.ResetTemp(ctx); err != nil {
		t.Fatalf("ResetTemp on symlinked tmp: %v", err)
	}
	if got, err := os.ReadFile(sharedFile); err != nil || string(got) != "shared-data" {
		t.Fatalf("shared file lost when tmp was symlinked: %q, err=%v", got, err)
	}
	lfi, err := os.Lstat(tmpDir)
	if err != nil || lfi.Mode()&os.ModeSymlink != 0 || !lfi.IsDir() {
		t.Fatalf("tmp should be a real directory after ResetTemp: %v, err=%v", lfi, err)
	}
}

func TestDiskUsageBoundedAndContextRespect(t *testing.T) {
	b, err := NewLocalWorkspaceBackend(
		t.TempDir(),
		WithHostProjectID("__bots__"),
		WithActiveProcsFunc(func() int { return 3 }),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Write known bytes inside workspace and a larger file outside via symlink (must not be counted).
	outside := filepath.Join(t.TempDir(), "huge.bin")
	if err := os.WriteFile(outside, make([]byte, 10_000), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(b.SharedDir(), "ext-link.bin")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(b.SharedDir(), "a.bin"), make([]byte, 128), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(b.WorkspaceRoot(), "tmp", "b.bin"), make([]byte, 256), 0o600); err != nil {
		t.Fatal(err)
	}

	// Unreadable subdir should be skipped cleanly when not running as root.
	unreadable := filepath.Join(b.SharedDir(), "locked")
	if err := os.MkdirAll(unreadable, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unreadable, "hidden.bin"), make([]byte, 512), 0o600); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 {
		if err := os.Chmod(unreadable, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(unreadable, 0o700) })
	}

	st, err := b.Status(context.Background())
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.ActiveProcs != 3 {
		t.Fatalf("ActiveProcs = %d, want 3", st.ActiveProcs)
	}
	wantBytes := int64(128 + 256)
	if os.Geteuid() == 0 {
		wantBytes += 512
	}
	if st.DiskUsedBytes != wantBytes {
		t.Fatalf("DiskUsedBytes = %d, want %d", st.DiskUsedBytes, wantBytes)
	}

	// Verify wire JSON shape matches BotComputerStatus (active_bots is [], not null).
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("json.Unmarshal: %v", err)
	}
	if decoded["backend_kind"] != KindLocalWorkspace {
		t.Fatalf("json backend_kind = %v", decoded["backend_kind"])
	}
	if decoded["host_project_id"] != "__bots__" {
		t.Fatalf("json host_project_id = %v", decoded["host_project_id"])
	}
	if bots, ok := decoded["active_bots"].([]any); !ok || len(bots) != 0 {
		t.Fatalf("json active_bots = %#v, want empty array []", decoded["active_bots"])
	}

	// Bounded walk stops early when maxWalkEntries is reached.
	bounded, err := NewLocalWorkspaceBackend(t.TempDir(), WithMaxWalkEntries(2))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		name := filepath.Join(bounded.SharedDir(), "f"+string(rune('a'+i))+".bin")
		if err := os.WriteFile(name, make([]byte, 100), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	bst, err := bounded.Status(context.Background())
	if err != nil {
		t.Fatalf("bounded Status: %v", err)
	}
	if bst.DiskUsedBytes >= 1000 {
		t.Fatalf("expected bounded walk to stop early, got %d bytes", bst.DiskUsedBytes)
	}

	// Canceled context fails promptly.
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := b.Status(canceled); !errors.Is(err, context.Canceled) {
		t.Fatalf("Status canceled = %v, want context.Canceled", err)
	}
}
