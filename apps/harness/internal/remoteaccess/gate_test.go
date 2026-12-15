package remoteaccess

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
)

func TestTunnelListenerGate(t *testing.T) {
	r := newRig(t, "", nil)
	r.on()

	h := r.do("GET", "/health", "", nil)
	if h.status != 200 || h.body["ok"] != true {
		t.Fatalf("health %d %s", h.status, h.raw)
	}
	for k, v := range map[string]string{"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"} {
		if h.header.Get(k) != v {
			t.Errorf("%s = %q", k, h.header.Get(k))
		}
	}

	// No token, the local desktop token, a token in the query.
	if res := r.do("GET", "/v1/projects", "", nil); res.status != 401 || res.code() != "device_not_paired" {
		t.Fatalf("no token: %d %s", res.status, res.raw)
	}
	if res := r.do("GET", "/v1/projects", "the-local-api-token", nil); res.status != 401 || res.code() != "device_not_paired" {
		t.Fatalf("local token: %d %s", res.status, res.raw)
	}

	tok, id := r.pair(false)
	if res := r.do("GET", "/v1/projects?token="+tok, "", nil); res.status != 401 || res.code() != "query_token_refused" {
		t.Fatalf("query token: %d %s", res.status, res.raw)
	}
	// Pending: nothing but /pair/me.
	if res := r.do("GET", "/v1/projects", tok, nil); res.status != 403 || res.code() != "device_pending" {
		t.Fatalf("pending: %d %s", res.status, res.raw)
	}
	if res := r.do("GET", "/pair/me", tok, nil); res.status != 200 || res.body["status"] != StatusPending {
		t.Fatalf("me pending: %d %s", res.status, res.raw)
	}
	if st := r.m.Status(); st.Pending != 1 || st.Devices[0].Name != "Test phone" {
		t.Fatalf("status %+v", st.Devices)
	}

	if err := r.m.Confirm(id); err != nil {
		t.Fatal(err)
	}
	res := r.do("GET", "/v1/projects", tok, nil)
	if res.status != 200 || res.body["path"] != "/v1/projects" || res.body["auth"] != "" {
		t.Fatalf("active read: %d %s", res.status, res.raw)
	}
	if res.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("cache-control %q", res.header.Get("Cache-Control"))
	}
	for k := range res.header {
		if strings.HasPrefix(k, "Access-Control-") {
			t.Fatalf("CORS header %s on the tunnel listener", k)
		}
	}
	if res := r.do("POST", "/v1/projects/p1/messages", tok, map[string]string{"text": "hi"}); res.status != 200 {
		t.Fatalf("send: %d %s", res.status, res.raw)
	}
	if res := r.do("GET", "/pair/me", tok, nil); res.body["status"] != StatusActive || len(res.body["permissions"].([]any)) != 4 {
		t.Fatalf("me active: %s", res.raw)
	}
	if st := r.m.Status(); st.Online != 1 || !st.Devices[0].Online || st.Devices[0].LastSeen == nil {
		t.Fatalf("online %+v", st)
	}

	// Local-only routes.
	for _, c := range []struct{ m, p string }{
		{"GET", "/v1/settings"}, {"PUT", "/v1/settings"}, {"GET", "/v1/remote"}, {"POST", "/v1/remote/enable"},
		{"GET", "/v1/projects/p1/secrets"}, {"PATCH", "/v1/projects/p1"}, {"POST", "/v1/projects"},
		{"POST", "/v1/fs/pick-folder"}, {"GET", "/v1/diagnostics"}, {"POST", "/mcp/x"}, {"POST", "/v1/projects/p1/unknown"},
	} {
		if res := r.do(c.m, c.p, tok, nil); res.status != 403 || res.code() != "remote_forbidden" {
			t.Errorf("%s %s: %d %s", c.m, c.p, res.status, res.raw)
		}
	}
	// Paths read differently by the router are refused (or redirected to their canonical form, never served).
	noFollow := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for _, p := range []string{"/v1/projects/p1/../../settings", "/v1/projects/p1%2Fsecrets", "/v1//projects"} {
		req, _ := http.NewRequest("GET", r.base()+p, nil)
		req.URL.RawPath = p
		req.Header.Set("Authorization", "Bearer "+tok)
		res, err := noFollow.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != 400 && res.StatusCode != 403 && res.StatusCode != 404 && res.StatusCode != 301 && res.StatusCode != 307 {
			t.Errorf("%s: %d", p, res.StatusCode)
		}
	}

	// Read-only.
	if err := r.m.SetReadOnly(id, true); err != nil {
		t.Fatal(err)
	}
	if res := r.do("POST", "/v1/projects/p1/approvals/a1", tok, map[string]string{"decision": "allow"}); res.status != 403 || res.code() != "remote_read_only" {
		t.Fatalf("read-only answer: %d %s", res.status, res.raw)
	}
	if res := r.do("GET", "/v1/projects/p1/agents", tok, nil); res.status != 200 {
		t.Fatalf("read-only read: %d", res.status)
	}
	_ = r.m.SetReadOnly(id, false)

	// A preflight gets nothing.
	if res := r.do("OPTIONS", "/v1/projects", "", nil); res.status != 405 || res.header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("preflight: %d %v", res.status, res.header)
	}

	// Revoke.
	if err := r.m.Revoke(id); err != nil {
		t.Fatal(err)
	}
	if res := r.do("GET", "/v1/projects", tok, nil); res.status != 401 || res.code() != "device_not_paired" {
		t.Fatalf("revoked: %d %s", res.status, res.raw)
	}
}

// A paired phone answers an approval once: "allow" or "deny". Saving a rule (allow_always), allowing for the rest of
// the request (allow_for_turn, allow_all_for_turn) or anything unreadable is refused at the gate, before the bridge
// (security review finding 5).
func TestRemoteApprovalAnswersAreOnceOnly(t *testing.T) {
	r := newRig(t, "", nil)
	r.on()
	tok, _ := r.pair(true)
	for _, d := range []string{"allow", "deny"} {
		res := r.do("POST", "/v1/projects/p1/approvals/a1", tok, map[string]string{"decision": d, "note": "ok"})
		if res.status != 200 || res.body["path"] != "/v1/projects/p1/approvals/a1" {
			t.Errorf("%s: %d %s", d, res.status, res.raw)
		}
	}
	for _, body := range []any{
		map[string]string{"decision": "allow_always", "match": "curl"},
		map[string]string{"decision": "allow_always"},
		map[string]string{"decision": "allow_for_turn"},
		map[string]string{"decision": "allow_all_for_turn"},
		map[string]string{"decision": "allow", "match": "*"},
		map[string]any{"decision": []string{"allow"}},
		"not json",
		nil,
	} {
		if res := r.do("POST", "/v1/projects/p1/approvals/a1", tok, body); res.status != 403 || res.code() != "remote_decision_forbidden" || res.body["error"].(map[string]any)["hint"] == nil {
			t.Errorf("%v: %d %s", body, res.status, res.raw)
		}
	}
}

func TestPermissionSettingAppliesToEveryDevice(t *testing.T) {
	r := newRig(t, "", func(o *Options) { o.Allow = Perms{ClassSend: true} })
	r.on()
	tok, _ := r.pair(true)
	if res := r.do("POST", "/v1/projects/p1/approvals/a1", tok, nil); res.status != 403 || res.code() != "remote_forbidden" {
		t.Fatalf("answer without the permission: %d %s", res.status, res.raw)
	}
	if res := r.do("POST", "/v1/projects/p1/cancel", tok, nil); res.status != 403 {
		t.Fatalf("stop without the permission: %d", res.status)
	}
	if res := r.do("POST", "/v1/projects/p1/messages", tok, nil); res.status != 200 {
		t.Fatalf("send: %d", res.status)
	}
}

func TestPairingThroughTheListener(t *testing.T) {
	r := newRig(t, "", nil)
	r.on()
	st, _ := r.m.IssueCode()
	claim := func(from string, body any) resp {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest("POST", r.base()+"/pair/claim", bytes.NewReader(b))
		req.Header.Set("Cf-Connecting-Ip", from)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		out := resp{status: res.StatusCode, header: res.Header, raw: string(raw)}
		_ = json.Unmarshal(raw, &out.body)
		return out
	}
	for i := 1; i < MaxWrongTry; i++ {
		if res := claim("203.0.113.9", map[string]string{"code": "ZZZZ-ZZZZ"}); res.status != 403 || res.code() != "pairing_code_invalid" {
			t.Fatalf("wrong %d: %d %s", i, res.status, res.raw)
		}
	}
	res := claim("203.0.113.9", map[string]string{"code": "ZZZZ-ZZZZ"})
	if res.status != 429 || res.code() != "pairing_backoff" || res.header.Get("Retry-After") != "30" {
		t.Fatalf("backoff: %d %s %v", res.status, res.raw, res.header)
	}
	if res := claim("203.0.113.9", map[string]string{"code": st.Pairing.Code}); res.status != 429 {
		t.Fatalf("right code while waiting: %d", res.status)
	}
	// The phone, from another address, still pairs with the same code.
	if res := claim("198.51.100.7", map[string]string{"code": st.Pairing.Code, "name": "Phone"}); res.status != 201 {
		t.Fatalf("right code from another source: %d %s", res.status, res.raw)
	}
	if res := r.do("POST", "/pair/claim", "", "not an object"); res.status != 400 {
		t.Fatalf("bad body: %d", res.status)
	}
}

func TestClaimRateLimit(t *testing.T) {
	r := newRig(t, "", func(o *Options) { o.ClaimSpacing = time.Hour })
	r.on()
	_, _ = r.m.IssueCode()
	_ = r.do("POST", "/pair/claim", "", map[string]string{"code": "x"})
	res := r.do("POST", "/pair/claim", "", map[string]string{"code": "x"})
	if res.status != 429 || res.code() != "pairing_rate_limited" || res.header.Get("Retry-After") != "1" {
		t.Fatalf("%d %s", res.status, res.raw)
	}
}

func TestStaticWebApp(t *testing.T) {
	web := t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(web, "index.html"), []byte("<!doctype html><title>Octo</title>"), 0o644))
	must(os.MkdirAll(filepath.Join(web, "assets"), 0o755))
	must(os.WriteFile(filepath.Join(web, "assets", "app-abc.js"), []byte("console.log(1)"), 0o644))
	must(os.WriteFile(filepath.Join(web, "manifest.webmanifest"), []byte("{}"), 0o644))
	must(os.WriteFile(filepath.Join(web, ".secret"), []byte("x"), 0o644))
	r := newRig(t, "", func(o *Options) { o.WebDir = web })
	r.on()
	for _, p := range []string{"/", "/settings/general"} {
		res := r.do("GET", p, "", nil)
		if res.status != 200 || !strings.Contains(res.raw, "<title>Octo</title>") {
			t.Fatalf("%s: %d %q", p, res.status, res.raw)
		}
		if csp := res.header.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") || !strings.Contains(csp, "frame-ancestors 'none'") {
			t.Fatalf("csp %q", csp)
		}
	}
	if res := r.do("GET", "/assets/app-abc.js", "", nil); res.status != 200 || !strings.Contains(res.header.Get("Cache-Control"), "immutable") {
		t.Fatalf("asset %d %v", res.status, res.header)
	}
	if res := r.do("GET", "/manifest.webmanifest", "", nil); res.header.Get("Content-Type") != "application/manifest+json" {
		t.Fatalf("manifest type %q", res.header.Get("Content-Type"))
	}
	for _, p := range []string{"/missing.js", "/.secret"} {
		if res := r.do("GET", p, "", nil); res.status != 404 && !strings.Contains(res.raw, "<title>Octo</title>") {
			t.Fatalf("%s: %d", p, res.status)
		}
	}
	if res := r.do("POST", "/", "", nil); res.status != 405 {
		t.Fatalf("POST /: %d", res.status)
	}
}

func TestStaticWebAppPregzippedAssets(t *testing.T) {
	web := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	gzipBytes := func(s string) []byte {
		var buf bytes.Buffer
		gw := gzip.NewWriter(&buf)
		_, err := gw.Write([]byte(s))
		must(err)
		must(gw.Close())
		return buf.Bytes()
	}

	const jsRaw = "console.log('pregzipped-js-ok');"
	const cssRaw = "body { color: #112233; }"
	jsGZ := gzipBytes(jsRaw)
	cssGZ := gzipBytes(cssRaw)

	must(os.WriteFile(filepath.Join(web, "index.html"), []byte("<!doctype html><title>Octo</title>"), 0o644))
	must(os.MkdirAll(filepath.Join(web, "assets"), 0o755))
	// Only .gz exists on disk (raw removed by web-pregzip).
	must(os.WriteFile(filepath.Join(web, "assets", "app-123.js.gz"), jsGZ, 0o644))
	must(os.WriteFile(filepath.Join(web, "assets", "style-456.css.gz"), cssGZ, 0o644))
	// Hidden .gz must still be rejected.
	must(os.WriteFile(filepath.Join(web, "assets", ".hidden.js.gz"), jsGZ, 0o644))
	// Both raw and .gz exist: gzip client gets .gz, non-gzip client gets raw.
	must(os.WriteFile(filepath.Join(web, "assets", "both-789.js"), []byte("raw-content"), 0o644))
	must(os.WriteFile(filepath.Join(web, "assets", "both-789.js.gz"), gzipBytes("gz-content"), 0o644))

	r := newRig(t, "", func(o *Options) { o.WebDir = web })
	r.on()
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	fetch := func(method, p, acceptEncoding string) (int, http.Header, []byte) {
		req, err := http.NewRequest(method, r.base()+p, nil)
		must(err)
		if acceptEncoding != "" {
			req.Header.Set("Accept-Encoding", acceptEncoding)
		}
		res, err := client.Do(req)
		must(err)
		defer res.Body.Close()
		b, err := io.ReadAll(res.Body)
		must(err)
		return res.StatusCode, res.Header, b
	}

	// 1. Client accepting gzip receives raw .gz bytes + Content-Encoding: gzip + exact MIME type.
	for _, tc := range []struct {
		path string
		ct   string
		want []byte
	}{
		{"/assets/app-123.js", "application/javascript; charset=utf-8", jsGZ},
		{"/assets/style-456.css", "text/css; charset=utf-8", cssGZ},
	} {
		status, hdr, body := fetch(http.MethodGet, tc.path, "gzip, deflate, br")
		if status != http.StatusOK {
			t.Fatalf("%s gzip status = %d", tc.path, status)
		}
		if hdr.Get("Content-Type") != tc.ct {
			t.Fatalf("%s Content-Type = %q, want %q", tc.path, hdr.Get("Content-Type"), tc.ct)
		}
		if hdr.Get("Content-Encoding") != "gzip" {
			t.Fatalf("%s Content-Encoding = %q, want gzip", tc.path, hdr.Get("Content-Encoding"))
		}
		if !strings.Contains(hdr.Get("Vary"), "Accept-Encoding") {
			t.Fatalf("%s Vary = %q, want Accept-Encoding", tc.path, hdr.Values("Vary"))
		}
		if !strings.Contains(hdr.Get("Cache-Control"), "immutable") {
			t.Fatalf("%s Cache-Control = %q", tc.path, hdr.Get("Cache-Control"))
		}
		if !bytes.Equal(body, tc.want) {
			t.Fatalf("%s gzipped body mismatch", tc.path)
		}
	}

	// 2. Client NOT accepting gzip (absent or q=0) receives transparently gunzipped bytes, no Content-Encoding.
	for _, ae := range []string{"", "gzip;q=0"} {
		for _, tc := range []struct {
			path string
			ct   string
			want string
		}{
			{"/assets/app-123.js", "application/javascript; charset=utf-8", jsRaw},
			{"/assets/style-456.css", "text/css; charset=utf-8", cssRaw},
		} {
			status, hdr, body := fetch(http.MethodGet, tc.path, ae)
			if status != http.StatusOK {
				t.Fatalf("%s (%q) status = %d", tc.path, ae, status)
			}
			if hdr.Get("Content-Type") != tc.ct {
				t.Fatalf("%s (%q) Content-Type = %q, want %q", tc.path, ae, hdr.Get("Content-Type"), tc.ct)
			}
			if hdr.Get("Content-Encoding") != "" {
				t.Fatalf("%s (%q) unexpected Content-Encoding = %q", tc.path, ae, hdr.Get("Content-Encoding"))
			}
			if !strings.Contains(hdr.Get("Vary"), "Accept-Encoding") {
				t.Fatalf("%s (%q) Vary = %q, want Accept-Encoding", tc.path, ae, hdr.Values("Vary"))
			}
			if string(body) != tc.want {
				t.Fatalf("%s (%q) body = %q, want %q", tc.path, ae, string(body), tc.want)
			}
		}
	}

	// 3. HEAD request without gzip sets Content-Length and MIME without body.
	status, hdr, body := fetch(http.MethodHead, "/assets/app-123.js", "")
	if status != http.StatusOK || len(body) != 0 || hdr.Get("Content-Type") != "application/javascript; charset=utf-8" {
		t.Fatalf("HEAD status=%d ct=%q len=%d", status, hdr.Get("Content-Type"), len(body))
	}

	// 4. Both raw and .gz present: gzip prefers .gz, non-gzip serves raw.
	_, hdrGZ, bodyGZ := fetch(http.MethodGet, "/assets/both-789.js", "gzip")
	if hdrGZ.Get("Content-Encoding") != "gzip" || !bytes.Equal(bodyGZ, gzipBytes("gz-content")) {
		t.Fatalf("both gzip: enc=%q", hdrGZ.Get("Content-Encoding"))
	}
	_, hdrRaw, bodyRaw := fetch(http.MethodGet, "/assets/both-789.js", "")
	if hdrRaw.Get("Content-Encoding") != "" || string(bodyRaw) != "raw-content" {
		t.Fatalf("both non-gzip: enc=%q body=%q", hdrRaw.Get("Content-Encoding"), string(bodyRaw))
	}

	// 5. Hidden .gz and missing files return 404; index.html stays uncompressed.
	for _, p := range []string{"/assets/.hidden.js", "/assets/missing.js"} {
		st, _, _ := fetch(http.MethodGet, p, "gzip")
		if st != http.StatusNotFound {
			t.Fatalf("%s status = %d, want 404", p, st)
		}
	}
	st, hdrIdx, bodyIdx := fetch(http.MethodGet, "/", "gzip")
	if st != http.StatusOK || hdrIdx.Get("Content-Encoding") != "" || !strings.Contains(string(bodyIdx), "<title>Octo</title>") {
		t.Fatalf("index.html status=%d enc=%q body=%q", st, hdrIdx.Get("Content-Encoding"), string(bodyIdx))
	}
}

func TestNoWebAppPage(t *testing.T) {
	r := newRig(t, "", nil)
	r.on()
	res := r.do("GET", "/", "", nil)
	if res.status != 503 || !strings.Contains(res.raw, "phone app is not installed") {
		t.Fatalf("%d %s", res.status, res.raw)
	}
}

// The control routes live on the main bridge, behind its local token.
func TestControlRoutesNeedTheLocalToken(t *testing.T) {
	r := newRig(t, "", nil)
	ctl := r.m.ControlHandler()
	srv := httptest.NewServer(bridge.New(nil, nil, nil, bridge.WithAPIToken("local-token"),
		bridge.WithMount("/v1/remote", ctl), bridge.WithMount("/v1/remote/", ctl)))
	defer srv.Close()
	get := func(method, path, token, body string) (int, string) {
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b := make([]byte, 4096)
		n, _ := res.Body.Read(b)
		return res.StatusCode, string(b[:n])
	}
	if code, _ := get("GET", "/v1/remote", "", ""); code != 401 {
		t.Fatalf("no token: %d", code)
	}
	if code, body := get("GET", "/v1/remote", "local-token", ""); code != 200 || !strings.Contains(body, `"state":"off"`) {
		t.Fatalf("local token: %d %s", code, body)
	}
	if code, body := get("POST", "/v1/remote/enable", "local-token", ""); code != 409 || !strings.Contains(body, "remote_ack_required") {
		t.Fatalf("enable without ack: %d %s", code, body)
	}
	if code, body := get("POST", "/v1/remote/enable", "local-token", `{"acknowledge":true}`); code != 200 || !strings.Contains(body, `"state":"starting"`) && !strings.Contains(body, `"state":"on"`) {
		t.Fatalf("enable: %d %s", code, body)
	}
	eventually(t, "on", func() bool { return r.m.Status().State == StateOn })
	if code, body := get("POST", "/v1/remote/pairing", "local-token", ""); code != 200 || !strings.Contains(body, `"pairing":{"code"`) {
		t.Fatalf("pairing: %d %s", code, body)
	}
	if code, _ := get("DELETE", "/v1/remote/devices/dev_nope", "local-token", ""); code != 404 {
		t.Fatalf("unknown device: %d", code)
	}
	if code, _ := get("PATCH", "/v1/remote/devices/dev_nope", "local-token", `{}`); code != 400 {
		t.Fatalf("patch without read_only: %d", code)
	}
	if code, body := get("POST", "/v1/remote/disable", "local-token", ""); code != 200 || !strings.Contains(body, `"state":"off"`) {
		t.Fatalf("disable: %d %s", code, body)
	}
}

func TestGateAttachmentBodyLimit(t *testing.T) {
	var seenBytes int
	api := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, err := io.Copy(io.Discard, r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
			return
		}
		seenBytes = int(n)
		w.WriteHeader(http.StatusCreated)
	})
	r := newRig(t, "", func(o *Options) {
		o.Allow = map[Class]bool{ClassSend: true}
		o.API = api
	})
	r.on()
	tok, _ := r.pair(true)

	// 1.5 MiB body exceeds maxBody (1 MiB) but is allowed for POST /v1/projects/*/attachments (6 MiB cap).
	payload := strings.Repeat("a", 1500<<10)
	req, _ := http.NewRequest(http.MethodPost, r.base()+"/v1/projects/p1/attachments", strings.NewReader(payload))
	req.Header.Set("Authorization", "Bearer "+tok)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusCreated || seenBytes != len(payload) {
		t.Fatalf("attachment upload: status=%d seen=%d want 201/%d", res.StatusCode, seenBytes, len(payload))
	}

	// Same 1.5 MiB body on /messages must be rejected by the 1 MiB MaxBytesReader.
	req2, _ := http.NewRequest(http.MethodPost, r.base()+"/v1/projects/p1/messages", strings.NewReader(payload))
	req2.Header.Set("Authorization", "Bearer "+tok)
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized message: status=%d want 413", res2.StatusCode)
	}
}
