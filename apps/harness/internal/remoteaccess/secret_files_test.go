package remoteaccess

import (
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

// S-7: a paired device, read-only or not, cannot read .env files, keys or credential files through the tunnel.
func TestDeviceCannotReadSecretFiles(t *testing.T) {
	r := newRig(t, "", nil)
	r.on()
	tok, id := r.pair(false)
	if err := r.m.Confirm(id); err != nil {
		t.Fatal(err)
	}
	for _, readOnly := range []bool{true, false} {
		if err := r.m.SetReadOnly(id, readOnly); err != nil {
			t.Fatal(err)
		}
		for _, p := range []string{".env", ".env.local", "app/.env.production", "certs/server.key", "tls/cert.pem", ".ssh/id_rsa",
			"id_ed25519", "deploy/.aws/credentials", ".npmrc", "x/.ENV", "a%2F.env"} {
			res := r.do("GET", "/v1/projects/p1/files/content?path="+p, tok, nil)
			if res.status != 403 || res.code() != "remote_forbidden" {
				t.Errorf("read_only=%v %s: %d %s", readOnly, p, res.status, res.raw)
			}
		}
		// Several path parameters: any secret one refuses.
		if res := r.do("GET", "/v1/projects/p1/files/content?path=README.md&path=.env", tok, nil); res.status != 403 {
			t.Errorf("read_only=%v two paths: %d", readOnly, res.status)
		}
		for _, p := range []string{"README.md", "src/main.go", ".env.example", "id_rsa.pub", "docs/keys.md", "environment.ts"} {
			if res := r.do("GET", "/v1/projects/p1/files/content?path="+p, tok, nil); res.status != 200 {
				t.Errorf("read_only=%v %s: %d %s", readOnly, p, res.status, res.raw)
			}
		}
	}
	if !bridge.SecretFile(`dir\.env`) || bridge.SecretFile("src/.environment") {
		t.Fatal("SecretFile: backslash or near-miss names")
	}
}
