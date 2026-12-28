package remoteaccess

import (
	"net/http"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

// readsSecretFile reports a request for the content of a secret file (GET /v1/projects/{pid}/files/content).
func readsSecretFile(r *http.Request) bool {
	segs := split(r.URL.Path)
	if r.Method != http.MethodGet || len(segs) != 5 || segs[0] != "v1" || segs[1] != "projects" || segs[3] != "files" || segs[4] != "content" {
		return false
	}
	for _, p := range r.URL.Query()["path"] {
		if bridge.SecretFile(p) {
			return true
		}
	}
	return false
}
