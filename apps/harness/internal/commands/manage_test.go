package commands_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/projcfg"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestStartAdhocForceStopAndRestart(t *testing.T) {
	f := newFixture(t, projcfg.Command{Name: "Server", Command: "echo ready; trap '' TERM; sleep 30"})
	ctx := context.Background()

	// StartAdhoc launches a custom shell command and reports a live OS PID.
	adhoc, err := f.svc.StartAdhoc(ctx, f.pid, "", "echo adhoc-hello", "")
	if err != nil {
		t.Fatalf("StartAdhoc: %v", err)
	}
	if adhoc.PID <= 0 {
		t.Fatalf("expected live PID > 0 on StartAdhoc, got %d", adhoc.PID)
	}
	if adhoc.Name != "echo adhoc-hello" {
		t.Fatalf("expected default name 'echo adhoc-hello', got %q", adhoc.Name)
	}
	out := f.wait(adhoc.ID)
	if out.status != projectstore.RunFinished || out.exit != 0 || !strings.Contains(out.stdout, "adhoc-hello") {
		t.Fatalf("unexpected adhoc outcome: %+v", out)
	}
	settled, err := f.svc.Get(ctx, f.pid, adhoc.ID)
	if err != nil {
		t.Fatalf("Get adhoc: %v", err)
	}
	if settled.PID != 0 {
		t.Fatalf("expected finished run PID to be 0, got %d", settled.PID)
	}

	// Restarting a finished ad-hoc run spawns a new run with the same command & cwd.
	restartedAdhoc, err := f.svc.Restart(ctx, f.pid, adhoc.ID)
	if err != nil {
		t.Fatalf("Restart finished adhoc: %v", err)
	}
	if restartedAdhoc.ID == adhoc.ID {
		t.Fatalf("expected new run ID on Restart")
	}
	out2 := f.wait(restartedAdhoc.ID)
	if out2.status != projectstore.RunFinished || !strings.Contains(out2.stdout, "adhoc-hello") {
		t.Fatalf("unexpected restarted adhoc outcome: %+v", out2)
	}

	// StopWith(force=true) sends SIGKILL immediately without waiting for StopGrace (300ms) even when TERM is ignored.
	srv, err := f.svc.Start(ctx, f.pid, "Server", "")
	if err != nil {
		t.Fatalf("Start Server: %v", err)
	}
	if srv.PID <= 0 {
		t.Fatalf("expected live PID > 0 on Server, got %d", srv.PID)
	}
	time.Sleep(80 * time.Millisecond)
	t0 := time.Now()
	stopped, err := f.svc.StopWith(ctx, f.pid, srv.ID, true)
	elapsed := time.Since(t0)
	if err != nil {
		t.Fatalf("StopWith(force): %v", err)
	}
	if stopped.Status != projectstore.RunStopped {
		t.Fatalf("expected status stopped, got %q", stopped.Status)
	}
	if elapsed >= 250*time.Millisecond {
		t.Fatalf("expected immediate SIGKILL under 250ms, took %v", elapsed)
	}
	_ = f.wait(srv.ID)

	// Restarting a running command stops the old process and starts a fresh one with a new PID.
	srv2, err := f.svc.Start(ctx, f.pid, "Server", "")
	if err != nil {
		t.Fatalf("Start Server 2: %v", err)
	}
	srv3, err := f.svc.Restart(ctx, f.pid, srv2.ID)
	if err != nil {
		t.Fatalf("Restart running Server: %v", err)
	}
	if srv3.ID == srv2.ID || srv3.Status != projectstore.RunRunning || srv3.PID <= 0 {
		t.Fatalf("unexpected restarted server: %+v", srv3)
	}
	prevRow, err := f.svc.Get(ctx, f.pid, srv2.ID)
	if err != nil {
		t.Fatalf("Get stopped previous server: %v", err)
	}
	if prevRow.Status != projectstore.RunStopped {
		t.Fatalf("expected previous server status stopped, got %q", prevRow.Status)
	}
	_, _ = f.svc.StopWith(ctx, f.pid, srv3.ID, true)
}

func TestStopProject(t *testing.T) {
	f := newFixture(t, projcfg.Command{Name: "Sleeper", Command: "sleep 30"})
	ctx := context.Background()
	run1, err := f.svc.Start(ctx, f.pid, "Sleeper", "")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	f.svc.StopProject(f.pid)
	out := f.wait(run1.ID)
	if out.status != projectstore.RunStopped {
		t.Fatalf("status = %q, want stopped", out.status)
	}
}

func TestWorktreeCommandsSuggestionsAndRestart(t *testing.T) {
	f := newFixture(t, projcfg.Command{Name: "Where", Command: "pwd"})
	ctx := context.Background()

	folders, err := f.db.Folders(ctx)
	if err != nil {
		t.Fatal(err)
	}
	wtDir := filepath.Join(f.db.Dir(), "worktrees", "wrk_cmd1", "app")
	wtSub := filepath.Join(wtDir, "sub")
	if err := os.MkdirAll(wtSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, "Makefile"), []byte("wt-only-target:\n\t@echo ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ws, err := f.db.CreateWorktreeWorkspace(ctx, projectstore.Workspace{
		ID: "wrk_cmd1", Kind: "worktree", Title: "cmd-wt", State: "ready",
	}, []projectstore.WorkspaceFolder{
		{WorkspaceID: "wrk_cmd1", FolderID: folders[0].ID, FolderLabel: "app", Path: wtDir},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Suggestions in the worktree see the worktree Makefile, while shared does not.
	wtSug, err := f.svc.Suggestions(ctx, f.pid, ws.ID)
	if err != nil || len(wtSug) != 1 || wtSug[0].Name != "wt-only-target" {
		t.Fatalf("worktree suggestions = %+v %v", wtSug, err)
	}
	sharedSug, err := f.svc.Suggestions(ctx, f.pid)
	if err != nil || len(sharedSug) != 0 {
		t.Fatalf("shared suggestions = %+v %v", sharedSug, err)
	}

	// Start in worktree + StartAdhoc in worktree subdir.
	rShared, err := f.svc.Start(ctx, f.pid, "Where", "")
	if err != nil {
		t.Fatal(err)
	}
	f.wait(rShared.ID)
	rWT, err := f.svc.Start(ctx, f.pid, "Where", "", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rWT.WorkspaceID != ws.ID || rWT.Cwd != wtDir {
		t.Fatalf("worktree run = %+v, want workspace %q cwd %q", rWT, ws.ID, wtDir)
	}
	f.wait(rWT.ID)

	rSub, err := f.svc.StartAdhoc(ctx, f.pid, "Sub", "pwd", "sub", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rSub.WorkspaceID != ws.ID || rSub.Cwd != wtSub {
		t.Fatalf("worktree adhoc sub = %+v, want cwd %q", rSub, wtSub)
	}
	f.wait(rSub.ID)

	// Filtering runs by workspace returns only runs in that workspace.
	wtRuns, err := f.svc.Runs(ctx, f.pid, "", 0, ws.ID)
	if err != nil || len(wtRuns) != 2 {
		t.Fatalf("wtRuns = %+v %v, want 2", wtRuns, err)
	}
	sharedRuns, err := f.svc.Runs(ctx, f.pid, "", 0, projectstore.SharedWorkspace)
	if err != nil || len(sharedRuns) != 1 || sharedRuns[0].ID != rShared.ID {
		t.Fatalf("sharedRuns = %+v %v, want 1 (%s)", sharedRuns, err, rShared.ID)
	}

	// Restarting a worktree run validates prev.Cwd against the worktree and stays in wtSub.
	restarted, err := f.svc.Restart(ctx, f.pid, rSub.ID)
	if err != nil {
		t.Fatalf("Restart worktree run: %v", err)
	}
	if restarted.WorkspaceID != ws.ID || restarted.Cwd != wtSub {
		t.Fatalf("restarted = %+v, want workspace %q cwd %q", restarted, ws.ID, wtSub)
	}
	f.wait(restarted.ID)

	// Unknown workspace returns workspace_not_found.
	if _, err := f.svc.Start(ctx, f.pid, "Where", "", "wrk_nope"); cmdErr(t, err).Code != "workspace_not_found" {
		t.Fatalf("expected workspace_not_found, got %v", err)
	}

	// Deleting worktree directory causes Start and Restart to return workspace_missing.
	if err := os.RemoveAll(wtDir); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Start(ctx, f.pid, "Where", "", ws.ID); cmdErr(t, err).Code != "workspace_missing" {
		t.Fatalf("expected workspace_missing on Start, got %v", err)
	}
	if _, err := f.svc.Restart(ctx, f.pid, rSub.ID); cmdErr(t, err).Code != "workspace_missing" {
		t.Fatalf("expected workspace_missing on Restart, got %v", err)
	}
}
