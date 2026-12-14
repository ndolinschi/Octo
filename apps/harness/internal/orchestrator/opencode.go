package orchestrator

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/openaiclient"
)

// OpenCode transport choices returned by SelectOpenCodeTransport.
const (
	OpenCodeTransportAnthropic       = "anthropic"
	OpenCodeTransportOpenAIResponses = "openai-responses"
	OpenCodeTransportOpenAIChat      = "openai-chat"
)

type noOpenCodeError struct{ msg string }

func (e noOpenCodeError) Error() string { return e.msg }

// IsNoOpenCode reports whether err indicates OpenCode API is not configured.
func IsNoOpenCode(err error) bool {
	var e noOpenCodeError
	return errors.As(err, &e)
}

// SetOpenCode swaps the live OpenCode API key, base URL, and SDK transport mode.
// Running turns continue with their current configuration; subsequent calls see
// the updated configuration immediately.
func (o *Orchestrator) SetOpenCode(apiKey, baseURL, sdk string) {
	k := strings.TrimSpace(apiKey)
	b := config.ResolveOpenCodeBaseURL(baseURL)
	s := config.NormalizeOpenCodeSDK(sdk)

	o.openCodeMu.Lock()
	o.openCodeKeyVal = k
	o.openCodeKeySet = true
	o.openCodeBaseVal = b
	o.openCodeSDKVal = s
	if o.ocClientBase != b {
		o.ocAnthropic = nil
		o.ocOpenAI = nil
		o.ocClientBase = ""
	}
	o.openCodeMu.Unlock()
}

func (o *Orchestrator) openCodeKey() string {
	o.openCodeMu.RLock()
	set := o.openCodeKeySet
	val := o.openCodeKeyVal
	o.openCodeMu.RUnlock()
	if set {
		return val
	}
	if o.opts.OpenCodeKeyFunc != nil {
		return strings.TrimSpace(o.opts.OpenCodeKeyFunc())
	}
	return strings.TrimSpace(o.opts.OpenCodeAPIKey)
}

func (o *Orchestrator) openCodeBaseURL() string {
	o.openCodeMu.RLock()
	val := o.openCodeBaseVal
	o.openCodeMu.RUnlock()
	if val != "" {
		return val
	}
	if o.opts.OpenCodeBaseURLFunc != nil {
		if u := strings.TrimSpace(o.opts.OpenCodeBaseURLFunc()); u != "" {
			return config.ResolveOpenCodeBaseURL(u)
		}
	}
	return config.ResolveOpenCodeBaseURL(o.opts.OpenCodeBaseURL)
}

func (o *Orchestrator) openCodeSDK() string {
	o.openCodeMu.RLock()
	val := o.openCodeSDKVal
	o.openCodeMu.RUnlock()
	if val != "" {
		return val
	}
	if o.opts.OpenCodeSDKFunc != nil {
		if s := strings.TrimSpace(o.opts.OpenCodeSDKFunc()); s != "" {
			return config.NormalizeOpenCodeSDK(s)
		}
	}
	return config.NormalizeOpenCodeSDK(o.opts.OpenCodeSDK)
}

func (o *Orchestrator) openCodeOff() string {
	if o.openCodeKey() != "" {
		return ""
	}
	return config.NoOpenCodeMessage
}

func (o *Orchestrator) modelOff(model string) string {
	if config.IsOpenCodeModel(model) {
		return o.openCodeOff()
	}
	return o.builtinOff()
}

func (o *Orchestrator) modelAvailable(model string) error {
	if config.IsOpenCodeModel(model) {
		if msg := o.openCodeOff(); msg != "" {
			return noOpenCodeError{msg}
		}
		return nil
	}
	if msg := o.builtinOff(); msg != "" {
		return noBuiltinLoopError{msg}
	}
	return nil
}

func (o *Orchestrator) defaultOpenCodeModel() string {
	if strings.Contains(strings.ToLower(o.openCodeBaseURL()), "/zen/go") {
		return config.OpenCodePrefix + "glm-4.7"
	}
	return config.OpenCodePrefix + "claude-sonnet-4-5"
}

// SelectOpenCodeTransport chooses the SDK transport for a bare OpenCode model
// ID under the configured OPENCODE_SDK mode:
//   - "anthropic": always Anthropic /messages (x-api-key)
//   - "openai":    always OpenAI (GPT/Codex -> /responses, others -> /chat/completions)
//   - "auto":      Claude -> Anthropic /messages; GPT/Codex -> OpenAI /responses; others -> OpenAI /chat/completions
func SelectOpenCodeTransport(rawModel, sdk string) string {
	switch config.NormalizeOpenCodeSDK(sdk) {
	case config.OpenCodeSDKAnthropic:
		return OpenCodeTransportAnthropic
	case config.OpenCodeSDKOpenAI:
		if openaiclient.IsResponsesModel(rawModel) {
			return OpenCodeTransportOpenAIResponses
		}
		return OpenCodeTransportOpenAIChat
	default:
		if openaiclient.IsClaudeModel(rawModel) {
			return OpenCodeTransportAnthropic
		}
		if openaiclient.IsResponsesModel(rawModel) {
			return OpenCodeTransportOpenAIResponses
		}
		return OpenCodeTransportOpenAIChat
	}
}

func (o *Orchestrator) openCodeClients() (anthropicC agent.ModelClient, openAIC *openaiclient.Client) {
	baseURL := o.openCodeBaseURL()
	o.openCodeMu.RLock()
	if o.ocClientBase == baseURL && o.ocAnthropic != nil && o.ocOpenAI != nil {
		anthropicC, openAIC = o.ocAnthropic, o.ocOpenAI
		o.openCodeMu.RUnlock()
		return anthropicC, openAIC
	}
	o.openCodeMu.RUnlock()

	o.openCodeMu.Lock()
	defer o.openCodeMu.Unlock()
	if o.ocClientBase != baseURL || o.ocAnthropic == nil || o.ocOpenAI == nil {
		var antOpts []anthropicclient.Option
		antOpts = append(antOpts, anthropicclient.WithXAPIKey(), anthropicclient.WithKeyFunc(o.openCodeKey))
		if o.opts.ResponseObserver != nil {
			antOpts = append(antOpts, anthropicclient.WithResponseObserver(anthropicclient.ResponseObserver(o.opts.ResponseObserver)))
		}
		o.ocAnthropic = anthropicclient.New("", baseURL, "", antOpts...)

		var oaOpts []openaiclient.Option
		oaOpts = append(oaOpts, openaiclient.WithKeyFunc(o.openCodeKey), openaiclient.WithWire(openaiclient.WireAuto))
		if o.opts.ResponseObserver != nil {
			oaOpts = append(oaOpts, openaiclient.WithResponseObserver(openaiclient.ResponseObserver(o.opts.ResponseObserver)))
		}
		o.ocOpenAI = openaiclient.New("", baseURL, oaOpts...)
		o.ocClientBase = baseURL
	}
	return o.ocAnthropic, o.ocOpenAI
}

func (o *Orchestrator) clientForModel(model string) (client agent.ModelClient, wireModel string, useRouter bool) {
	if raw, ok := config.ParseOpenCodeModel(model); ok {
		ant, oa := o.openCodeClients()
		if SelectOpenCodeTransport(raw, o.openCodeSDK()) == OpenCodeTransportAnthropic {
			return ant, raw, false
		}
		return oa, raw, false
	}
	return o.opts.Client, model, true
}

func (rt *runtime) loopGateFor(model string) func(context.Context) error {
	if err := rt.o.modelAvailable(model); err != nil {
		return func(context.Context) error { return err }
	}
	return rt.gate()
}

func (rt *runtime) sideModel() string {
	m := rt.models.SideModel()
	if rt.models.Side == "" && config.IsOpenCodeModel(rt.models.Orchestrator) && rt.o.modelOff(m) != "" {
		return rt.models.Orchestrator
	}
	return m
}

// ResponseObserver adapts a header observer to anthropicclient / openaiclient.
var _ func(host, model string, header http.Header) = nil
