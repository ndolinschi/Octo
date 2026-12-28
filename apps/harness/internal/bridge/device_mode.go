package bridge

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// refuseDeviceMode is the one check of a paired device's requests (NewAPI): Bypass permissions, any mode based on it, and
// Autopilot can be turned on only on the computer, whichever route's body names them ("mode", a plan's "next_mode"). It
// wraps the routes themselves, so it reads the body the handler reads (after any plugin middleware).
func (s *Server) refuseDeviceMode(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch {
			next.ServeHTTP(w, r)
			return
		}
		// A read error is sticky on the body, so the handler still sees it (413 and the like).
		head, _ := io.ReadAll(io.LimitReader(r.Body, maxBody))
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
		// Plain strings, decoded as decode() does: a null or a wrong type after "bypass" leaves "bypass" here, and a
		// decode error does not clear the fields already read.
		var in struct {
			Mode     string `json:"mode"`
			NextMode string `json:"next_mode"`
		}
		_ = json.NewDecoder(bytes.NewReader(head)).Decode(&in)
		for _, m := range []string{in.Mode, in.NextMode} {
			m = strings.TrimSpace(m)
			if m == modes.ModeAutopilot {
				writeProblem(w, http.StatusForbidden, usererr.SessionRefused("autopilot_remote_denied", "", "autopilot mode cannot be enabled from a remote device"))
				return
			}
			if m != "" && s.svc.ModeRequiresConfirmation(m) {
				writeProblem(w, http.StatusForbidden, usererr.SessionRefused("bypass_remote_denied", "", "bypass mode cannot be enabled from a remote device"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
