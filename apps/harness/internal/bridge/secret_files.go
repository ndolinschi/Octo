package bridge

import (
	"context"
	"encoding/json"
	"path"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/review"
)

// A paired device reads project files, but not the content of the ones that hold secrets (S-7): .env files, private
// keys and certificates, credential files and directories. The phone has no need for them, and its token is a bearer
// token that travels through the tunnel. The gate (internal/remoteaccess) refuses the file route; this file holds the
// names and what the other routes that carry content do for a device.

var secretFileNames = map[string]bool{
	".env": true, "id_rsa": true, "id_dsa": true, "id_ecdsa": true, "id_ed25519": true, ".netrc": true, ".pgpass": true,
	".npmrc": true, ".pypirc": true, ".git-credentials": true, "credentials": true, "harness.env": true,
}

var secretFileExts = []string{".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"}

var secretDirs = map[string]bool{".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true, ".docker": true}

// envExamples are .env files meant to be committed, without values.
var envExamples = map[string]bool{".env.example": true, ".env.sample": true, ".env.template": true, ".env.dist": true}

// SecretFile reports a project-relative path that names a secret file.
func SecretFile(p string) bool {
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

// secretReviewFile reports that the diff or the bytes of p in a review would show a secret file, under its own name
// or the one it was renamed or copied from.
func secretReviewFile(files []review.File, p string) bool {
	if SecretFile(p) {
		return true
	}
	for _, f := range files {
		if (f.Path == p || f.OldPath == p) && (SecretFile(f.Path) || (f.OldPath != "" && SecretFile(f.OldPath))) {
			return true
		}
	}
	return false
}

// deviceApproval is a as a device sees it: the request to write a secret file carries no lines of it. The device still
// sees the title, the path and the size of the change, so it can answer.
func deviceApproval(a approval.Approval) approval.Approval {
	if SecretFile(a.Detail.Path) {
		a.Detail.Patch = ""
	}
	return a
}

// approvalsFor is the list as the caller may see it: whole on the computer, through deviceApproval on a device.
func approvalsFor(ctx context.Context, list []approval.Approval) []approval.Approval {
	if IsRemoteDevice(ctx) {
		for i := range list {
			list[i] = deviceApproval(list[i])
		}
	}
	return list
}

// DeviceEvent is an event's data as a device gets it, on the stream and on the long poll (see deviceApproval).
func DeviceEvent(typ string, data []byte) []byte {
	if typ != "approval.requested" {
		return data
	}
	// Every other field (type, seq) is kept as it is.
	var ev map[string]json.RawMessage
	var a approval.Approval
	if json.Unmarshal(data, &ev) != nil || json.Unmarshal(ev["approval"], &a) != nil {
		return data
	}
	if !SecretFile(a.Detail.Path) {
		return data
	}
	// Approval and a map of raw JSON always marshal.
	ev["approval"], _ = json.Marshal(deviceApproval(a))
	out, _ := json.Marshal(ev)
	return out
}
