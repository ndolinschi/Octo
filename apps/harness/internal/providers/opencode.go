package providers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

const (
	openCodeOKFor   = 5 * time.Minute
	openCodeDownFor = 30 * time.Second
)

// OpenCodeState describes the live OpenCode API gateway configuration.
type OpenCodeState struct {
	Ready   bool
	BaseURL string
	SDK     string
	APIKey  string
}

type openCodeCacheEntry struct {
	models []Model
	err    string
	at     time.Time
	ok     bool
}

type openCodeProbeState struct {
	authFailed bool
	detail     string
	keySig     string
	baseURL    string
}

var defaultOpenCodeCatalogue = []Model{
	{ID: "claude-sonnet-4-5", Label: "Claude Sonnet 4.5", Source: SourceCatalogue},
	{ID: "claude-opus-4-6", Label: "Claude Opus 4.6", Source: SourceCatalogue},
	{ID: "claude-haiku-4-5", Label: "Claude Haiku 4.5", Source: SourceCatalogue},
	{ID: "gpt-5.2-codex", Label: "GPT-5.2 Codex", Source: SourceCatalogue},
	{ID: "gpt-5.2", Label: "GPT-5.2", Source: SourceCatalogue},
	{ID: "qwen3-coder", Label: "Qwen3 Coder", Source: SourceCatalogue},
	{ID: "deepseek-v3", Label: "DeepSeek V3", Source: SourceCatalogue},
	{ID: "glm-4.7", Label: "GLM-4.7", Source: SourceCatalogue},
	{ID: "kimi-k2", Label: "Kimi K2", Source: SourceCatalogue},
}

var defaultOpenCodeGoCatalogue = []Model{
	{ID: "glm-4.7", Label: "GLM-4.7", Source: SourceCatalogue},
	{ID: "kimi-k2", Label: "Kimi K2", Source: SourceCatalogue},
	{ID: "minimax-m2", Label: "MiniMax M2", Source: SourceCatalogue},
	{ID: "qwen3-coder", Label: "Qwen3 Coder", Source: SourceCatalogue},
	{ID: "deepseek-v3", Label: "DeepSeek V3", Source: SourceCatalogue},
}

func isOpenCodeGoURL(baseURL string) bool {
	return strings.Contains(strings.ToLower(baseURL), "/zen/go")
}

func fallbackOpenCodeModels(baseURL string) []Model {
	if isOpenCodeGoURL(baseURL) {
		return slices.Clone(defaultOpenCodeGoCatalogue)
	}
	return slices.Clone(defaultOpenCodeCatalogue)
}

// FetchOpenCodeModels fetches the live model catalog from GET <baseURL>/models
// (OpenAI /models list format).
func FetchOpenCodeModels(ctx context.Context, baseURL, apiKey string) ([]Model, error) {
	base := config.ResolveOpenCodeBaseURL(baseURL)
	target := base + "/models"
	ctx, cancel := context.WithTimeout(ctx, reachTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if strings.TrimSpace(apiKey) != "" {
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	}
	resp, err := reachClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, target)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	models, err := parseOpenCodeModels(raw)
	if err != nil {
		return nil, err
	}
	if len(models) == 0 {
		return nil, fmt.Errorf("no models returned by %s", target)
	}
	return models, nil
}

func parseOpenCodeModels(raw []byte) ([]Model, error) {
	type rawModel struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		DisplayName string `json:"display_name"`
	}
	var items []rawModel
	var envelope struct {
		Data []rawModel `json:"data"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil && len(envelope.Data) > 0 {
		items = envelope.Data
	} else if err := json.Unmarshal(raw, &items); err != nil {
		return nil, err
	}
	out := make([]Model, 0, len(items))
	seen := map[string]bool{}
	for _, it := range items {
		id := strings.TrimSpace(it.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(it.DisplayName)
		if label == "" {
			label = strings.TrimSpace(it.Name)
		}
		if label == "" {
			label = id
		}
		out = append(out, Model{ID: id, Label: label, Source: SourceCatalogue})
	}
	return out, nil
}

func (s *Service) openCodeFetcher() func(context.Context, string, string) ([]Model, error) {
	if s.opts.OpenCodeFetch != nil {
		return s.opts.OpenCodeFetch
	}
	return FetchOpenCodeModels
}

func openCodeCacheKey(baseURL, apiKey string) string {
	return config.ResolveOpenCodeBaseURL(baseURL) + "\x00" + strconv.FormatBool(strings.TrimSpace(apiKey) != "")
}

func (s *Service) openCodeModels(ctx context.Context, st OpenCodeState, passive, force bool) ([]Model, string) {
	base := config.ResolveOpenCodeBaseURL(st.BaseURL)
	key := openCodeCacheKey(base, st.APIKey)

	s.mu.Lock()
	if s.ocCache == nil {
		s.ocCache = map[string]openCodeCacheEntry{}
	}
	entry, cached := s.ocCache[key]
	s.mu.Unlock()

	now := s.opts.Now()
	fresh := false
	if cached {
		ttl := openCodeDownFor
		if entry.ok {
			ttl = openCodeOKFor
		}
		fresh = now.Sub(entry.at) < ttl
	}

	shouldFetch := force || (!passive && !fresh && (st.Ready || isLocalURL(base) || s.opts.OpenCodeFetch != nil))
	if shouldFetch {
		// Skip automatic remote network fetch when completely unconfigured (no key, default public URL, no custom fetcher).
		if !force && !st.Ready && !isLocalURL(base) && s.opts.OpenCodeFetch == nil {
			shouldFetch = false
		}
	}

	if shouldFetch {
		fetch := s.openCodeFetcher()
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), reachTimeout)
		got, err := fetch(fctx, base, st.APIKey)
		cancel()
		if err == nil && len(got) > 0 {
			entry = openCodeCacheEntry{models: got, at: s.opts.Now(), ok: true}
		} else {
			errMsg := "empty model list"
			if err != nil {
				errMsg = shortError(err)
			}
			// Preserve previously fetched catalog if we had one, else fallback gracefully.
			prev := entry.models
			if len(prev) == 0 {
				prev = fallbackOpenCodeModels(base)
			}
			entry = openCodeCacheEntry{models: prev, err: errMsg, at: s.opts.Now(), ok: false}
		}
		s.mu.Lock()
		s.ocCache[key] = entry
		s.mu.Unlock()
	}

	models := slices.Clone(entry.models)
	if len(models) == 0 {
		models = fallbackOpenCodeModels(base)
	}
	return models, entry.err
}

func openCodeCatalogueFor(baseModels []Model, d config.Models) []Model {
	out := slices.Clone(baseModels)
	for _, id := range []string{d.Orchestrator, d.Fast, d.Balanced, d.Deep, d.Side} {
		raw, ok := config.ParseOpenCodeModel(id)
		if !ok || slices.ContainsFunc(out, func(m Model) bool { return m.ID == raw }) {
			continue
		}
		out = append(out, Model{ID: raw, Label: raw, Source: SourceCatalogue})
	}
	return out
}

func openCodeDefaultModel(models []Model, d config.Models, baseURL string) string {
	if raw, ok := config.ParseOpenCodeModel(d.Orchestrator); ok {
		return raw
	}
	if !isOpenCodeGoURL(baseURL) && slices.ContainsFunc(models, func(m Model) bool { return m.ID == "claude-sonnet-4-5" }) {
		return "claude-sonnet-4-5"
	}
	if len(models) > 0 {
		return models[0].ID
	}
	return "claude-sonnet-4-5"
}

func (s *Service) openCodeProvider(st OpenCodeState, defaults config.Models, passive bool) Provider {
	base := config.ResolveOpenCodeBaseURL(st.BaseURL)
	models, fetchErr := s.openCodeModels(context.Background(), st, passive, false)
	models = openCodeCatalogueFor(models, defaults)
	defModel := openCodeDefaultModel(models, defaults, base)

	p := Provider{
		ID:                 IDOpenCodeAPI,
		Kind:               KindAPI,
		Label:              "OpenCode API",
		LoginHint:          "Add an API key in Settings (OPENCODE_API_KEY).",
		Models:             models,
		DefaultModel:       defModel,
		FlatRate:           isOpenCodeGoURL(base),
		AcceptsCustomModel: true,
	}
	if !st.Ready {
		p.State = StateNotConnected
		p.Problem = usererr.ProviderNotConnected(p.Label, p.LoginHint, config.NoOpenCodeMessage)
		p.Reason = p.Problem.Message
		return p
	}
	if fetchErr != "" {
		p.ModelsError = fetchErr
	}
	s.mu.Lock()
	ps := s.ocProbe
	s.mu.Unlock()
	if ps.authFailed && ps.keySig == st.APIKey && ps.baseURL == base {
		p.State = StateError
		p.Problem = usererr.ApiKeyRejected(ps.detail)
		p.Reason = p.Problem.Message
		return p
	}
	p.State = StateReady
	return p
}

func (s *Service) recheckOpenCode(ctx context.Context) (Provider, bool) {
	if s.opts.OpenCode == nil {
		return Provider{}, false
	}
	st := s.opts.OpenCode()
	base := config.ResolveOpenCodeBaseURL(st.BaseURL)
	if !st.Ready {
		s.mu.Lock()
		s.ocProbe = openCodeProbeState{}
		s.mu.Unlock()
		s.Refresh()
		p, _ := s.Provider(IDOpenCodeAPI)
		return p, true
	}
	state, detail := ProbeModelAPI(ctx, base, st.APIKey, "", WithBearerAuth(), WithModelsPath("/models"))
	s.mu.Lock()
	switch state {
	case ModelUnauthorized:
		s.ocProbe = openCodeProbeState{authFailed: true, detail: detail, keySig: st.APIKey, baseURL: base}
	default:
		s.ocProbe = openCodeProbeState{}
	}
	s.mu.Unlock()
	// Also refresh live model catalog on recheck when reachable.
	if state == ModelReachable {
		_, _ = s.openCodeModels(ctx, st, false, true)
	}
	s.Refresh()
	p, _ := s.Provider(IDOpenCodeAPI)
	return p, true
}

func (s *Service) refreshOpenCodeModels(ctx context.Context) (Provider, bool) {
	if s.opts.OpenCode == nil {
		return Provider{}, false
	}
	st := s.opts.OpenCode()
	_, _ = s.openCodeModels(ctx, st, false, true)
	s.Refresh()
	p, _ := s.Provider(IDOpenCodeAPI)
	return p, true
}

func suggestOpenCode(p Provider, d config.Models) Suggested {
	pick := func(v, fallback string) string {
		if raw, ok := config.ParseOpenCodeModel(v); ok && raw != "" {
			return config.OpenCodePrefix + raw
		}
		return config.OpenCodePrefix + fallback
	}
	has := func(id string) bool {
		return slices.ContainsFunc(p.Models, func(m Model) bool { return m.ID == id })
	}
	firstMatching := func(candidates []string, def string) string {
		for _, c := range candidates {
			if has(c) {
				return c
			}
		}
		return def
	}
	def := p.DefaultModel
	if def == "" && len(p.Models) > 0 {
		def = p.Models[0].ID
	}
	if def == "" {
		def = "claude-sonnet-4-5"
	}
	fast := firstMatching([]string{"claude-haiku-4-5", "gpt-5.2", "qwen3-coder", "glm-4.7"}, def)
	balanced := firstMatching([]string{"claude-sonnet-4-5", "gpt-5.2-codex", "qwen3-coder", "glm-4.7"}, def)
	deep := firstMatching([]string{"claude-opus-4-6", "gpt-5.2-codex", "deepseek-v3", "kimi-k2"}, def)
	return Suggested{
		Orchestrator: pick(d.Orchestrator, def),
		Fast:         pick(d.Fast, fast),
		Balanced:     pick(d.Balanced, balanced),
		Deep:         pick(d.Deep, deep),
	}
}
