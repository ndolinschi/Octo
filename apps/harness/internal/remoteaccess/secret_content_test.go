package remoteaccess

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// No route gives a device the content of a secret file: the change, a content search, the request to write it
// (list, long poll and stream). The computer's own answers are unchanged.
func TestDeviceGetsNoSecretContentFromOtherRoutes(t *testing.T) {
	l := newLiveRig(t)
	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, ".env.local"), []byte("TOKEN=super-secret-old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := "/v1/projects/" + l.project(folder)

	open := l.call(l.tunnel, l.token, "GET", p+"/events/poll", nil)
	stream, _ := open.body["stream"].(string)
	sse, err := http.NewRequest("GET", l.lan+p+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	sse.Header.Set("Authorization", "Bearer "+l.token)
	events, err := http.DefaultClient.Do(sse)
	if err != nil {
		t.Fatal(err)
	}
	defer events.Body.Close()

	if got := l.call(l.local, "local-tok", "POST", p+"/messages", map[string]any{"text": "[write:.env.local]"}); got.status != 202 {
		t.Fatalf("message: %d %s", got.status, got.raw)
	}
	var local resp
	eventually(t, "an approval", func() bool {
		local = l.call(l.local, "local-tok", "GET", p+"/approvals", nil)
		return strings.Contains(local.raw, ".env.local")
	})
	if !strings.Contains(local.raw, "super-secret-old") {
		t.Fatalf("the computer lost the patch: %s", local.raw)
	}
	for _, base := range []string{l.tunnel, l.lan} {
		got := l.call(base, l.token, "GET", p+"/approvals", nil)
		if got.status != 200 || !strings.Contains(got.raw, ".env.local") || strings.Contains(got.raw, "super-secret") {
			t.Fatalf("device approvals: %d %s", got.status, got.raw)
		}
	}
	var polled string
	eventually(t, "the polled approval", func() bool {
		polled += l.call(l.tunnel, l.token, "GET", p+"/events/poll?wait=0.2&stream="+stream, nil).raw
		return strings.Contains(polled, "approval.requested")
	})
	var streamed []byte
	buf := make([]byte, 4096)
	for !strings.Contains(string(streamed), "event: approval.requested") || !strings.HasSuffix(string(streamed), "\n\n") {
		n, err := events.Body.Read(buf)
		streamed = append(streamed, buf[:n]...)
		if err != nil && err != io.EOF {
			t.Fatal(err)
		}
	}
	if strings.Contains(polled, "super-secret") || strings.Contains(string(streamed), "super-secret") {
		t.Fatalf("a device's events carry the file: poll %s\nstream %s", polled, streamed)
	}

	// The computer allows the write; the change is then recorded.
	var list struct {
		Approvals []struct{ ID string } `json:"approvals"`
	}
	if err := json.Unmarshal([]byte(local.raw), &list); err != nil {
		t.Fatal(err)
	}
	if got := l.call(l.local, "local-tok", "POST", p+"/approvals/"+list.Approvals[0].ID, map[string]any{"decision": "allow"}); got.status != 204 {
		t.Fatalf("allow: %d %s", got.status, got.raw)
	}
	var change string
	eventually(t, "the change", func() bool {
		got := l.call(l.local, "local-tok", "GET", p+"/changes/1", nil)
		change = got.raw
		return got.status == 200
	})
	if !strings.Contains(change, "super-secret-old") {
		t.Fatalf("the computer's change: %s", change)
	}
	named := p + "/files/search?mode=name&q=env"
	for _, readOnly := range []bool{false, true} {
		for _, full := range []bool{false, true} {
			if err := l.m.SetFullWorkspace(l.devID, full); err != nil {
				t.Fatal(err)
			}
			if err := l.m.SetReadOnly(l.devID, readOnly); err != nil {
				t.Fatal(err)
			}
			for _, base := range []string{l.tunnel, l.lan} {
				if got := l.call(base, l.token, "GET", p+"/changes/1", nil); got.status != 403 || got.code() != "remote_forbidden" || strings.Contains(got.raw, "first version") {
					t.Fatalf("readOnly=%v full=%v change: %d %s", readOnly, full, got.status, got.raw)
				}
				if got := l.call(base, l.token, "GET", named, nil); !strings.Contains(got.raw, ".env.local") {
					t.Fatalf("name search lost the file: %s", got.raw)
				}
				if got := l.call(base, l.token, "GET", p+"/files/search?mode=content&q=first+version", nil); got.status != 200 || strings.Contains(got.raw, ".env.local") {
					t.Fatalf("content search: %d %s", got.status, got.raw)
				}
			}
		}
	}
	if got := l.call(l.local, "local-tok", "GET", p+"/files/search?mode=content&q=first+version", nil); !strings.Contains(got.raw, ".env.local") {
		t.Fatalf("the computer's search: %s", got.raw)
	}
}
