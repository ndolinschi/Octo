package bridge

import (
	"testing"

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
