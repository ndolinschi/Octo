package orchestrator

import (
	"errors"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/limitdetect"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// limitError marks a failure the agent reported as a usage or rate limit;
// resetsAt is when the limit lifts, when the agent said so. transient is a bare
// rate limit (HTTP 429, RATE_LIMIT_EXCEEDED) that says nothing about the plan:
// it fails the turn and offers another account or model, but is not recorded
// as the agent's limit. overloaded is HTTP 529 / overloaded_error: retry with
// backoff on the same agent before opt-in fallback (see limit_fallback.go).
type limitError struct {
	resetsAt   *time.Time
	transient  bool
	overloaded bool
	reason     string
	cause      error
}

func (e *limitError) Error() string {
	if e.cause != nil {
		return "usage limit reached: " + e.cause.Error()
	}
	return "usage limit reached"
}

func (e *limitError) Unwrap() error { return e.cause }

// rpcLimit reports whether err is a JSON-RPC refusal that says the agent hit a
// usage limit. It is consulted on error paths only, after the login check.
func rpcLimit(ag plugins.Agent, err error) (*limitError, bool) {
	var rpcErr *acp.RPCError
	if !errors.As(err, &rpcErr) {
		return nil, false
	}
	in := limitdetect.Input{
		Messages: []string{rpcErr.Message},
		Data:     rpcErr.Data,
		Patterns: ag.LimitPatterns,
	}
	return fromDetect(limitdetect.Detect(in))
}

// limitFailure is the catalogue error for a limit hit of ag: the agent's plan
// limit, or a transient rate limit; another account is offered only when the
// agent can keep several.
func limitFailure(ag plugins.Agent, hit *limitError, details string) *usererr.Error {
	accounts := ag.AccountOf != "" || ag.AccountEnv != ""
	if hit.transient {
		return usererr.AgentRateLimited(ag.Label, details, accounts).Caused(hit)
	}
	return usererr.AgentLimitReached(ag.Label, details, accounts).Caused(hit)
}

// agentErrorLimit is rpcLimit for a mid-turn "agent_error" update.
func agentErrorLimit(ag plugins.Agent, ae acp.AgentError) (*limitError, bool) {
	in := limitdetect.Input{
		Messages: []string{ae.Message},
		Codes:    []string{ae.Code, ae.Name},
		Status:   ae.StatusCode,
		Data:     ae.Data,
		Patterns: ag.LimitPatterns,
	}
	return fromDetect(limitdetect.Detect(in))
}

func fromDetect(r limitdetect.Result) (*limitError, bool) {
	if !r.Hit() {
		return nil, false
	}
	hit := &limitError{resetsAt: r.ResetsAt, reason: r.Reason}
	switch r.Kind {
	case limitdetect.KindPlanLimit:
		hit.transient = false
	case limitdetect.KindTransientRate:
		hit.transient = true
	case limitdetect.KindOverloaded:
		hit.transient = true
		hit.overloaded = true
		if hit.reason == "" {
			hit.reason = "service overloaded"
		}
	default:
		return nil, false
	}
	return hit, true
}

// noteLimit passes what a run of an ACP agent showed about its usage limit to
// OnAgentLimit: a plan limit failure marks it reached, a successful run clears
// it. A transient rate limit changes nothing.
func (o *Orchestrator) noteLimit(agentID string, err error) {
	if o.opts.OnAgentLimit == nil || agentID == "" {
		return
	}
	var le *limitError
	switch {
	case err == nil:
		o.opts.OnAgentLimit(agentID, nil, false)
	case errors.As(err, &le) && le.transient && !le.overloaded:
	case errors.As(err, &le):
		o.opts.OnAgentLimit(agentID, le.resetsAt, true)
	}
}

// classifyTextLimit exposes limitdetect for stderr or log lines (same rules).
func classifyTextLimit(ag plugins.Agent, text string) (*limitError, bool) {
	in := limitdetect.Input{Messages: []string{text}, Patterns: ag.LimitPatterns}
	return fromDetect(limitdetect.Detect(in))
}
