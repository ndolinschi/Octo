package bridge

import (
	"context"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/review"
)

// A review diff is a secret file's under its own name, and under the one it was renamed or copied from.
func TestSecretReviewFile(t *testing.T) {
	files := []review.File{{Path: "config.txt", OldPath: ".env"}, {Path: "certs/a.pem"}, {Path: "new.go", OldPath: "old.go"}}
	for p, want := range map[string]bool{"config.txt": true, ".env": true, "certs/a.pem": true, "new.go": false, "old.go": false} {
		if secretReviewFile(files, p) != want {
			t.Errorf("secretReviewFile(%q) = %v", p, !want)
		}
	}
}

// Every list of approvals (a project's, a bot thread's) goes through approvalsFor: a device gets no lines of a secret
// file, the computer gets them all.
func TestApprovalsForADevice(t *testing.T) {
	list := func() []approval.Approval {
		return []approval.Approval{
			{ID: "a", Detail: approval.Detail{Path: ".env.local", Patch: "+TOKEN=x"}},
			{ID: "b", Detail: approval.Detail{Path: "main.go", Patch: "+package main"}},
		}
	}
	device := approvalsFor(WithRemoteDevice(context.Background()), list())
	if len(device) != 2 || device[0].Detail.Patch != "" || device[0].Detail.Path != ".env.local" || device[1].Detail.Patch == "" {
		t.Fatalf("device: %+v", device)
	}
	if local := approvalsFor(context.Background(), list()); local[0].Detail.Patch == "" {
		t.Fatalf("computer: %+v", local)
	}
}
