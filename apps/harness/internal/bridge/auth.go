package bridge

import (
	"net/http"
	"regexp"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/apitoken"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// WithAPIToken makes every /v1 route require "Authorization: Bearer <token>".
// /health and the MCP routes (which have their own per-session tokens) stay
// open, and so does a CORS preflight. The SSE routes also take the token
// as a ?token= query parameter, because a browser EventSource cannot set
// headers. An empty token leaves the bridge open (tests, --no-api-token).
func WithAPIToken(token string) Option { return func(s *Server) { s.apiToken = token } }

// sseRoute matches the routes a browser opens with EventSource: the bots event stream, the extensions event
// stream, the project event stream, a language-server session's stream, a terminal session's stream, and an agent login's stream.
var sseRoute = regexp.MustCompile(`^/v1/(bots/events|extensions/events|projects/[^/]+(/events|/lsp/sessions/[^/]+/events|/terminals/[^/]+/events)|providers/[^/]+/login/[^/]+/events)$`)

const unauthorizedMessage = "missing or invalid API token: send Authorization: Bearer <token> " +
	"(the token is HARNESS_API_TOKEN, or the file api-token in the harness data directory)"

func (s *Server) requireToken(next http.Handler) http.Handler {
	if s.apiToken == "" {
		if s.settingsLoopback {
			return rebindGuard(next)
		}
		return next
	}
	m, err := apitoken.NewMatcher(s.apiToken)
	if err != nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Routine webhooks perform their own constant-time SHA-256 bearer verification.
		if !strings.HasPrefix(r.URL.Path, "/v1/") || strings.HasPrefix(r.URL.Path, "/v1/webhooks/routines/") {
			next.ServeHTTP(w, r)
			return
		}
		if m.Match(presentedToken(r)) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("WWW-Authenticate", `Bearer realm="harness"`)
		writeError(w, http.StatusUnauthorized, "unauthorized", unauthorizedMessage)
	})
}

// presentedToken is the bearer token of the request: the Authorization header
// when there is one (a wrong header is never rescued by a query parameter), else
// ?token= on an SSE route only.
func presentedToken(r *http.Request) string {
	if h := r.Header.Get("Authorization"); h != "" {
		scheme, tok, ok := strings.Cut(h, " ")
		if ok && strings.EqualFold(scheme, "Bearer") {
			return tok
		}
		return ""
	}
	if r.Method == http.MethodGet && sseRoute.MatchString(r.URL.Path) {
		return r.URL.Query().Get("token")
	}
	return ""
}

// rebindGuard stands in for the token when there is none (--no-api-token, which
// serve allows only on a loopback bind): a request from this machine must name
// a loopback host. A web page that
// rebinds its own domain to 127.0.0.1 (DNS rebinding) reaches the bridge from
// a loopback peer but with its domain in Host, and without a token it would
// get every /v1 route, terminals included (S-6). A client on another machine
// (a non-loopback peer) is not this guard's concern.
func rebindGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if loopbackPeer(r.RemoteAddr) && !loopbackHost(r.Host) {
			writeProblem(w, http.StatusForbidden, usererr.Generic("forbidden", "host not allowed: without an API token the bridge answers only a loopback host name"))
			return
		}
		next.ServeHTTP(w, r)
	})
}
