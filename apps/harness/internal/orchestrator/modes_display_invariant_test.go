package orchestrator_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestSessionModeDisplayMatchesApprovalBehavior(t *testing.T) {
	type permExpect int
	const (
		permAsk permExpect = iota
		permAuto
	)

	cases := []struct {
		name        string
		access      string
		storedMode  string
		setBypass   bool // explicit bypass needs confirmed
		wantDisplay string
		perm        permExpect
		planWrite   bool // plan: edit attempt should complete without write
	}{
		{"full empty", projectstore.AccessFull, "", false, modes.ModeBypass, permAuto, false},
		{"full agent", projectstore.AccessFull, projectstore.ModeAgent, false, modes.ModeBypass, permAuto, false},
		{"full default", projectstore.AccessFull, modes.ModeDefault, false, modes.ModeDefault, permAsk, false},
		{"full bypass confirmed", projectstore.AccessFull, modes.ModeBypass, true, modes.ModeBypass, permAuto, false},
		{"supervised empty", projectstore.AccessSupervised, "", false, modes.ModeDefault, permAsk, false},
		{"supervised default", projectstore.AccessSupervised, modes.ModeDefault, false, modes.ModeDefault, permAsk, false},
		{"accept_edits empty", projectstore.AccessAcceptEdits, "", false, modes.ModeAcceptEdits, permAsk, false},
		{"accept_edits stored", projectstore.AccessAcceptEdits, modes.ModeAcceptEdits, false, modes.ModeAcceptEdits, permAsk, false},
		{"supervised plan", projectstore.AccessSupervised, modes.ModePlan, false, modes.ModePlan, permAsk, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rr := newACPRig(t, mockllm.New(0), fakeAgent("fake", true))
			subDir := t.TempDir()
			if err := os.WriteFile(filepath.Join(subDir, "README.md"), []byte("# demo\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			name := "p"
			acc := tc.access
			in := project.Input{Name: &name, Folders: &[]project.FolderInput{{Path: subDir}}, Access: &acc}
			p, err := rr.svc.Create(context.Background(), in)
			if err != nil {
				t.Fatal(err)
			}
			pid := p.ID
			if tc.storedMode == modes.ModeBypass && tc.setBypass {
				if _, _, err := rr.orch.SetSessionMode(context.Background(), pid, "", modes.ModeBypass, true, false); err != nil {
					t.Fatal(err)
				}
			} else if tc.storedMode != "" && tc.storedMode != modes.ModeBypass {
				if _, _, err := rr.orch.SetSessionMode(context.Background(), pid, "", tc.storedMode, false, false); err != nil {
					t.Fatal(err)
				}
			}

			rep, err := rr.orch.SessionModes(context.Background(), pid, "")
			if err != nil {
				t.Fatalf("SessionModes: %v", err)
			}
			if rep.CurrentMode != tc.wantDisplay {
				t.Fatalf("displayed mode = %q, want %q", rep.CurrentMode, tc.wantDisplay)
			}

			if tc.planWrite {
				noteBefore := filepath.Join(subDir, fakeacp.NoteFile)
				_ = os.Remove(noteBefore)
				got := rr.runCollect(t, pid, "[acp] summarize", nil)
				if got.status != "completed" {
					t.Fatalf("plan edit turn = %s", got.status)
				}
				if _, err := os.Stat(noteBefore); err == nil {
					t.Fatal("plan mode wrote a file")
				}
				if n, _ := rr.orch.Attention(pid); n != 0 {
					t.Fatalf("plan mode raised approvals: %d", n)
				}
				return
			}

			if tc.access == projectstore.AccessAcceptEdits && (tc.storedMode == "" || tc.storedMode == modes.ModeAcceptEdits) {
				noteBefore := filepath.Join(subDir, fakeacp.NoteFile)
				_ = os.Remove(noteBefore)
				got := rr.runCollect(t, pid, "[acp] summarize", nil)
				if got.status != "completed" {
					t.Fatalf("edit turn = %s", got.status)
				}
				if n, _ := rr.orch.Attention(pid); n != 0 {
					t.Fatalf("accept_edits edit raised approvals: %d", n)
				}
			}

			ap := rr.approver(t, pid, allowAll)
			got := rr.runCollect(t, pid, "[acp] [perm] run the tests", nil)
			if got.status != "completed" {
				t.Fatalf("perm turn = %s", got.status)
			}
			seen := ap.all()
			child := rr.acpChild(t, pid)
			switch tc.perm {
			case permAsk:
				if len(seen) != 1 {
					t.Fatalf("expected approval card, got %d: %+v", len(seen), seen)
				}
			case permAuto:
				if len(seen) != 0 {
					t.Fatalf("expected auto-allow, got approvals: %+v", seen)
				}
				if child.Result == nil || !strings.Contains(*child.Result, "permission chosen=p-allow-once") {
					t.Fatalf("result = %v", child.Result)
				}
			}
			if n, _ := rr.orch.Attention(pid); n != 0 {
				t.Fatalf("pending approvals: %d", n)
			}
		})
	}
}
