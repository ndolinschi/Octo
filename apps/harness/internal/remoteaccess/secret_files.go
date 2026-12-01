package remoteaccess

import (
	"net/http"
	"path"
	"strings"
)

// A paired device reads project files, but not the ones that hold secrets (S-7): .env files, private keys and
// certificates, credential files and directories. The phone has no need for them, and its token is a bearer token
// that travels through the tunnel.

var secretFileNames = map[string]bool{
	".env": true, "id_rsa": true, "id_dsa": true, "id_ecdsa": true, "id_ed25519": true, ".netrc": true, ".pgpass": true,
	".npmrc": true, ".pypirc": true, ".git-credentials": true, "credentials": true, "harness.env": true,
}

var secretFileExts = []string{".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"}

var secretDirs = map[string]bool{".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true, ".docker": true}

// envExamples are .env files meant to be committed, without values.
var envExamples = map[string]bool{".env.example": true, ".env.sample": true, ".env.template": true, ".env.dist": true}

// secretFile reports a project-relative path that names a secret file.
func secretFile(p string) bool {
	p = strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
	for _, seg := range strings.Split(p, "/") {
		if secretDirs[seg] {
			return true
		}
	}
	base := path.Base(p)
	switch {
	case secretFileNames[base]:
		return true
	case strings.HasPrefix(base, ".env.") && !envExamples[base]:
		return true
	case strings.HasPrefix(base, "id_") && !strings.HasSuffix(base, ".pub") && (strings.Contains(base, "rsa") || strings.Contains(base, "ed25519") || strings.Contains(base, "ecdsa") || strings.Contains(base, "dsa")):
		return true
	}
	for _, ext := range secretFileExts {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	return false
}

// readsSecretFile reports a request for the content of a secret file (GET /v1/projects/{pid}/files/content).
func readsSecretFile(r *http.Request) bool {
	segs := split(r.URL.Path)
	if r.Method != http.MethodGet || len(segs) != 5 || segs[0] != "v1" || segs[1] != "projects" || segs[3] != "files" || segs[4] != "content" {
		return false
	}
	for _, p := range r.URL.Query()["path"] {
		if secretFile(p) {
			return true
		}
	}
	return false
}
