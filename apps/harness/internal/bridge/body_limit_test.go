package bridge_test

import (
	"bytes"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/attachments"
)

// P2-6: a message body over the bridge's 1 MiB limit is 413 request_too_large
// with the limit in its sentence, not 400 "That request was not valid".
func TestBodyOverTheLimitIs413WithTheLimit(t *testing.T) {
	e := newEnv(t, nil)
	var p struct{ ID string }
	e.into(t, http.MethodPost, "/v1/projects", map[string]any{"name": "big", "folders": []map[string]string{{"path": t.TempDir()}}}, http.StatusCreated, &p)

	var resp struct {
		Error struct{ Code, Message, Hint, Details string } `json:"error"`
	}
	e.into(t, http.MethodPost, "/v1/projects/"+p.ID+"/messages", map[string]string{"text": strings.Repeat("x", 1<<20+10)}, http.StatusRequestEntityTooLarge, &resp)
	if resp.Error.Code != "request_too_large" || !strings.Contains(resp.Error.Message, "1 MB") || resp.Error.Hint == "" || !strings.Contains(resp.Error.Details, "1048576") {
		t.Fatalf("error = %+v", resp.Error)
	}

	// A malformed body under the limit is still 400 invalid_request.
	status, raw := e.do(t, http.MethodPost, "/v1/projects/"+p.ID+"/messages", nil)
	if status != http.StatusBadRequest || !strings.Contains(string(raw), "invalid_request") {
		t.Fatalf("empty body = %d %s", status, raw)
	}
}

func TestUniform413OnOversizedBodies(t *testing.T) {
	oversized := map[string]string{"pad": strings.Repeat("x", 1<<20+16)}

	t.Run("settings_and_pick_folder", func(t *testing.T) {
		se := newSettingsEnv(t, true)
		se.wantError(t, http.MethodPut, "/v1/settings", oversized, http.StatusRequestEntityTooLarge, "request_too_large")
		se.wantError(t, http.MethodPost, "/v1/fs/pick-folder", oversized, http.StatusRequestEntityTooLarge, "request_too_large")
	})

	t.Run("commands_run_and_stop", func(t *testing.T) {
		re := newReviewEnv(t, false)
		re.wantError(t, http.MethodPost, "/v1/projects/"+re.pid+"/commands/hello/run", oversized, http.StatusRequestEntityTooLarge, "request_too_large")
		re.wantError(t, http.MethodPost, "/v1/projects/"+re.pid+"/runs/run_missing/stop", oversized, http.StatusRequestEntityTooLarge, "request_too_large")
	})

	t.Run("multipart_attachment_before_file_part", func(t *testing.T) {
		e := newEnv(t, nil)
		var p struct{ ID string }
		e.into(t, http.MethodPost, "/v1/projects", map[string]any{"name": "att", "folders": []map[string]string{{"path": t.TempDir()}}}, http.StatusCreated, &p)

		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormField("other")
		if err != nil {
			t.Fatal(err)
		}
		// Exceed attachments.MaxBytes + uploadSlack (6 MiB) before the "file" part is reached.
		if _, err := fw.Write(bytes.Repeat([]byte("a"), attachments.MaxBytes+(1<<20)+1024)); err != nil {
			t.Fatal(err)
		}
		_ = mw.Close()

		req, err := http.NewRequest(http.MethodPost, e.url+"/v1/projects/"+p.ID+"/attachments", &buf)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want 413", resp.StatusCode)
		}
	})
}
