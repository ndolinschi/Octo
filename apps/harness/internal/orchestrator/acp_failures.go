package orchestrator

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"syscall"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/openaiclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/router"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// nothingError ends a turn in which the agent produced no text and no tool call.
// If it streamed reasoning before stopping, login is not the problem; otherwise
// a silent agent is usually one that is not logged in (keep any trailing stderr
// alongside the login hint in details).
func nothingError(ag plugins.Agent, stderr string, thoughtOnly bool) error {
	if thoughtOnly {
		return usererr.AgentNoAnswer(ag.Label, joinDetails("The agent streamed reasoning without writing an answer or calling a tool.", stderr))
	}
	return usererr.AgentSilent(ag.Label, ag.LoginCmd(), joinDetails(ag.Hint, stderr))
}

// agentErrorFailure turns a mid-turn session/update "agent_error" into a
// catalogue error instead of misreporting it as a silent login failure.
func agentErrorFailure(ag plugins.Agent, ae acp.AgentError, stderr string) error {
	var parts []string
	if ae.Name != "" {
		parts = append(parts, ae.Name)
	}
	if ae.Code != "" && !strings.EqualFold(ae.Code, ae.Name) {
		parts = append(parts, ae.Code)
	}
	if ae.Message != "" && !strings.EqualFold(ae.Message, ae.Name) {
		parts = append(parts, ae.Message)
	}
	detail := strings.Join(parts, ": ")
	if isAgentErrorAuth(ae) {
		return usererr.AgentNotLoggedIn(ag.Label, ag.LoginCmd(), joinDetails(detail, ag.Hint, stderr))
	}
	if hit, ok := agentErrorLimit(ag, ae); ok {
		return limitFailure(ag, hit, joinDetails(detail, stderr))
	}
	return usererr.AgentFailed(ag.Label, joinDetails(detail, stderr))
}

func isAgentErrorAuth(ae acp.AgentError) bool {
	if ae.StatusCode == http.StatusUnauthorized {
		return true
	}
	n := strings.ToLower(ae.Name + " " + ae.Code + " " + ae.Message)
	for _, s := range []string{
		"providerautherror", "authenticationerror", "autherror", "unauthorizederror",
		"authentication required", "auth required", "not authenticated",
		"not logged in", "login required", "unauthenticated",
		"invalid api key", "incorrect api key", "missing api key", "api key is required",
	} {
		if strings.Contains(n, s) {
			return true
		}
	}
	return false
}

func joinDetails(parts ...string) string {
	var out []string
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n\n")
}

// stopError explains a prompt that ended for another reason than end_turn.
func stopError(ag plugins.Agent, stop acp.StopReason) error {
	kind := usererr.StopUnknown
	switch stop {
	case acp.StopRefusal:
		kind = usererr.StopDeclined
	case acp.StopMaxTokens:
		kind = usererr.StopOutOfRoom
	case acp.StopMaxTurnRequests:
		kind = usererr.StopTooManyRequests
	}
	return usererr.AgentStopped(ag.Label, kind, string(stop))
}

// isAuthFailure reports whether err says the agent is not logged in: the
// client's own verdict (it offers no login it can complete) or the agent's
// JSON-RPC refusal ("Authentication required", usually -32000) of a session
// or a prompt.
func isAuthFailure(err error) bool {
	if errors.Is(err, acp.ErrAuthRequired) {
		return true
	}
	var rpcErr *acp.RPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	m := strings.ToLower(rpcErr.Message)
	for _, s := range []string{"authentication required", "auth required", "not authenticated", "not logged in", "login required", "unauthenticated"} {
		if strings.Contains(m, s) {
			return true
		}
	}
	return false
}

// acpFailure turns an error from talking to an ACP agent into the catalogue
// error the user sees. starting says the agent was still starting up.
func acpFailure(ag plugins.Agent, starting bool, err error) error {
	if isAuthFailure(err) {
		return usererr.AgentNotLoggedIn(ag.Label, ag.LoginCmd(), ag.Hint).Caused(err)
	}
	if hit, ok := rpcLimit(ag, err); ok {
		hit.cause = err
		return limitFailure(ag, hit, err.Error())
	}
	if u := launchRejection(ag, err); u != nil {
		return u
	}
	if u := cacheDamaged(ag, err); u != nil {
		return u
	}
	var me *acp.ModelError
	if errors.As(err, &me) {
		offers := me.Offers
		if len(offers) == 0 {
			offers = ag.Models
		}
		return usererr.AgentModelRejected(ag.Label, me.Model, offers, err.Error()).Caused(err)
	}
	var exit *acp.ExitError
	switch {
	case errors.Is(err, exec.ErrNotFound), errors.Is(err, fs.ErrNotExist):
		return usererr.AgentNotInstalled(ag.Label, ag.InstallCmd(), err.Error()).Caused(err)
	case errors.Is(err, context.DeadlineExceeded):
		return usererr.AgentTimedOut(ag.Label, err.Error()).Caused(err)
	case starting && (errors.As(err, &exit) || errors.Is(err, acp.ErrClosed)):
		return usererr.AgentExitedDuringStart(ag.Label, err.Error()).Caused(err)
	case errors.As(err, &exit) || errors.Is(err, acp.ErrClosed):
		return usererr.AgentCrashed(ag.Label, err.Error()).Caused(err)
	}
	return usererr.AgentFailed(ag.Label, err.Error()).Caused(err)
}

// startFailure is acpFailure for an agent that did not start; when the model
// was passed as a start-up argument, a refusal of it shows as an early exit.
func startFailure(t acpTarget, err error) error {
	ag := t.agent
	if u := launchRejection(ag, err); u != nil {
		return u
	}
	if u := cacheDamaged(ag, err); u != nil {
		return u
	}
	if _, limit := rpcLimit(ag, err); t.requested && len(ag.ModelArg) > 0 && !isAuthFailure(err) && !limit {
		return usererr.AgentModelRejected(ag.Label, t.model, ag.Models, "It did not start with that model. "+err.Error()).Caused(err)
	}
	return acpFailure(ag, true, err)
}

// describe is the catalogue error a failed turn, side question or child agent
// settles with: the one in err's chain, else the catalogue's reading of a known
// error type (budget, no built-in loop, the model provider's HTTP errors), else
// Unexpected with err's text as its details.
func describe(err error) *usererr.Error {
	if u := usererr.As(err); u != nil {
		return u
	}
	var be *router.BudgetError
	var api *anthropic.Error
	var oa *openaiclient.APIError
	switch {
	case errors.As(err, &be):
		return usererr.BudgetReached(be.Spent, be.Budget).Caused(err)
	case IsNoBuiltinLoop(err):
		return usererr.BuiltinLoopOff(err.Error()).Caused(err)
	case IsNoOpenCode(err):
		return usererr.ProviderNotConnected("OpenCode API", "Add an API key in Settings (OPENCODE_API_KEY).", err.Error()).Caused(err)
	case errors.Is(err, agent.ErrMaxTurns):
		return usererr.TooManySteps(err.Error()).Caused(err)
	case errors.As(err, &api) && (api.StatusCode == http.StatusUnauthorized || api.StatusCode == http.StatusForbidden):
		return usererr.ApiKeyRejected(err.Error()).Caused(err)
	case errors.As(err, &api):
		return usererr.ModelCallFailed(err.Error()).Caused(err)
	case errors.As(err, &oa) && oa.IsAuth():
		return usererr.ApiKeyRejected(err.Error()).Caused(err)
	case errors.As(err, &oa):
		return usererr.ModelCallFailed(err.Error()).Caused(err)
	case unreachable(err):
		return usererr.ModelUnreachable(err.Error()).Caused(err)
	}
	return usererr.Unexpected(err)
}

// unreachable: the model's service could not be reached or the connection broke
// off mid-answer (a router or provider that stopped).
func unreachable(err error) bool {
	var op *net.OpError
	var ue *url.Error
	return errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ECONNRESET) ||
		errors.As(err, &op) || errors.As(err, &ue)
}

// describeTurn is describe, naming the Octo router when the model is reached through it.
func (o *Orchestrator) describeTurn(err error) *usererr.Error {
	u := describe(err)
	if u.Code == "model_unreachable" && o.opts.Router != nil && o.opts.Router.Enabled() {
		return usererr.RouterUnreachable(u.Details).Caused(err)
	}
	return u
}
