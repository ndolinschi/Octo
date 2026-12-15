package config

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

const (
	defaultDataDir  = "./data/harness"
	defaultMaxTurns = 25

	DefaultMaxDepth = 3
	MaxDepthLimit   = 8
	DefaultAddr     = "127.0.0.1:8790"
	DefaultACPIdle  = 30 * time.Minute
	// DefaultMaxRunningSessions is HARNESS_MAX_RUNNING_SESSIONS's default; MaxRunningSessionsLimit its maximum.
	DefaultMaxRunningSessions = 6
	MaxRunningSessionsLimit   = 32
	// DefaultRouteTimeout is how long the route call may take before the
	// harness falls back to its own default tier.
	DefaultRouteTimeout = 2500 * time.Millisecond
)

// Tier policies: how an Octo router treats the tier hint (see docs).
const (
	TierPolicyAuto    = "auto"
	TierPolicyCeiling = "ceiling"
	TierPolicyFixed   = "fixed"
)

// ValidTierPolicy reports whether p is auto, ceiling or fixed.
func ValidTierPolicy(p string) bool {
	return p == TierPolicyAuto || p == TierPolicyCeiling || p == TierPolicyFixed
}

// Models maps agent kinds and tiers to model ids, plus the project's tier
// policy for an Octo router.
type Models struct {
	Orchestrator string `json:"orchestrator"`
	Fast         string `json:"fast"`
	Balanced     string `json:"balanced"`
	Deep         string `json:"deep"`
	// TierPolicy is auto, ceiling or fixed; empty means auto.
	TierPolicy string `json:"tier_policy"`
	// Side optionally overrides the model of side questions; empty means Fast.
	Side string `json:"side,omitempty"`
	// Judge optionally overrides the model used by Autopilot's tool-less judge;
	// empty means automatic (built-in orchestrator/balanced model when available,
	// else a tool-less prompt on the active ACP agent). In a PATCH, "auto" clears it.
	Judge string `json:"judge,omitempty"`
	// Small optionally overrides the Ollama model tag used by completion="small".
	Small string `json:"small,omitempty"`
	// Completion is the model of the editor's inline completion: "small" (the
	// dedicated Ollama small tier), "ollama:<model>", a Messages API model id, or a
	// tier name (fast, balanced, deep). Empty means the feature is off. In a
	// PATCH, "off" clears it. It cannot be an ACP agent.
	Completion string `json:"completion,omitempty"`
	// AutoCandidates optionally restricts and orders what spawn_agent tier
	// "auto" may choose from: fast, balanced, deep or acp:<id>[/<model>].
	// Empty means every API tier and every ready ACP agent.
	AutoCandidates []string `json:"auto_candidates,omitempty"`
	// LimitFallback optionally lists ordered fallback targets (up to MaxLimitFallback)
	// used within a turn when the orchestrator hits a plan usage limit.
	LimitFallback []string `json:"limit_fallback,omitempty"`
}

// MaxLimitFallback caps the number of fallback entries in Models.LimitFallback.
const MaxLimitFallback = 4

// ValidAutoCandidate reports whether s has the shape of an auto candidate: a
// tier name or an acp:<id>[/<model>] reference (existence is checked against
// the loaded agents elsewhere).
func ValidAutoCandidate(s string) bool {
	switch s {
	case "fast", "balanced", "deep":
		return true
	}
	return strings.HasPrefix(s, "acp:")
}

// SideModel is the model side questions run on: the project's fast tier unless
// Side overrides it.
func (m Models) SideModel() string {
	if m.Side != "" {
		return m.Side
	}
	return m.Fast
}

// JudgeModel returns the explicit Autopilot judge model override (with tier names
// resolved), or "" when automatic selection should be used.
func (m Models) JudgeModel() string {
	switch m.Judge {
	case "", JudgeAuto:
		return ""
	case "fast", "balanced", "deep":
		return m.ForTier(m.Judge)
	}
	return m.Judge
}

const (
	// CompletionOff is the PATCH value that clears Models.Completion.
	CompletionOff = "off"
	// JudgeAuto is the PATCH value that clears Models.Judge back to automatic.
	JudgeAuto = "auto"
	// CompletionSmall routes inline completion through Ollama's dedicated small tier.
	CompletionSmall = "small"
	// OllamaPrefix selects a specific Ollama model tag for inline completion.
	OllamaPrefix = "ollama:"
	// DefaultOllamaBaseURL is the default local Ollama server URL for the small completion tier.
	DefaultOllamaBaseURL = "http://127.0.0.1:11434"
	// DefaultOllamaSmallModel is the default Ollama model tag used by the small completion tier.
	DefaultOllamaSmallModel = "qwen2.5-coder:1.5b"

	// OpenCodePrefix routes a model through the direct OpenCode Zen/Go API gateway.
	OpenCodePrefix = "opencode:"
	// DefaultOpenCodeURL is the OpenCode Zen pay-as-you-go API base URL.
	DefaultOpenCodeURL = "https://opencode.ai/zen/v1"
	// OpenCodeGoURL is the OpenCode Go subscription API base URL.
	OpenCodeGoURL = "https://opencode.ai/zen/go/v1"
	// OpenCodeSDKAuto routes Claude via Anthropic /messages, GPT/Codex via OpenAI /responses, and others via /chat/completions.
	OpenCodeSDKAuto = "auto"
	// OpenCodeSDKAnthropic forces Anthropic /messages transport for all OpenCode models.
	OpenCodeSDKAnthropic = "anthropic"
	// OpenCodeSDKOpenAI forces OpenAI transport (/responses or /chat/completions) for all OpenCode models.
	OpenCodeSDKOpenAI = "openai"
)

// IsOpenCodeModel reports whether model has the opencode: provider prefix.
func IsOpenCodeModel(model string) bool {
	return strings.HasPrefix(model, OpenCodePrefix)
}

// ParseOpenCodeModel splits an opencode:<model> reference into its wire model ID.
func ParseOpenCodeModel(model string) (rawModel string, ok bool) {
	rest, found := strings.CutPrefix(model, OpenCodePrefix)
	if !found {
		return "", false
	}
	rest = strings.TrimSpace(rest)
	return rest, rest != ""
}

// ValidOpenCodeSDK reports whether s is empty or one of auto, anthropic, openai.
func ValidOpenCodeSDK(s string) bool {
	s = strings.ToLower(strings.TrimSpace(s))
	return s == "" || s == OpenCodeSDKAuto || s == OpenCodeSDKAnthropic || s == OpenCodeSDKOpenAI
}

// NormalizeOpenCodeSDK returns auto, anthropic, or openai (defaulting empty to auto).
func NormalizeOpenCodeSDK(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	switch s {
	case OpenCodeSDKAnthropic, OpenCodeSDKOpenAI:
		return s
	default:
		return OpenCodeSDKAuto
	}
}

// ResolveOpenCodeBaseURL returns raw trimmed of trailing slashes, or DefaultOpenCodeURL when empty.
func ResolveOpenCodeBaseURL(raw string) string {
	s := strings.TrimRight(strings.TrimSpace(raw), "/")
	if s == "" {
		return DefaultOpenCodeURL
	}
	return s
}

// SmallModel returns the configured Ollama small-tier model or the built-in default.
func (m Models) SmallModel() string {
	if m.Small != "" {
		return m.Small
	}
	return DefaultOllamaSmallModel
}

// IsOllamaCompletion reports whether Completion targets Ollama's small tier directly.
func (m Models) IsOllamaCompletion() bool {
	return m.Completion == CompletionSmall || strings.HasPrefix(m.Completion, OllamaPrefix)
}

// CompletionModel is the model inline completion runs on: Completion with a
// tier name or ollama: reference resolved; "" when the feature is off.
func (m Models) CompletionModel() string {
	switch {
	case m.Completion == "", m.Completion == CompletionOff:
		return ""
	case m.Completion == "fast", m.Completion == "balanced", m.Completion == "deep":
		return m.ForTier(m.Completion)
	case m.Completion == CompletionSmall:
		return m.SmallModel()
	case strings.HasPrefix(m.Completion, OllamaPrefix):
		tag := strings.TrimSpace(strings.TrimPrefix(m.Completion, OllamaPrefix))
		if tag == "" {
			return m.SmallModel()
		}
		return tag
	}
	return m.Completion
}

// Policy returns TierPolicy, defaulting to auto.
func (m Models) Policy() string {
	if m.TierPolicy == "" {
		return TierPolicyAuto
	}
	return m.TierPolicy
}

// ForTier returns the model id for a tier name, or "" for an unknown tier.
func (m Models) ForTier(tier string) string {
	switch tier {
	case "fast":
		return m.Fast
	case "balanced":
		return m.Balanced
	case "deep":
		return m.Deep
	}
	return ""
}

// DefaultCompletionMode returns the global inline-completion mode from
// HARNESS_COMPLETION_MODE: "small" when enabled, "off" otherwise.
func DefaultCompletionMode() string {
	if strings.TrimSpace(os.Getenv("HARNESS_COMPLETION_MODE")) == CompletionSmall {
		return CompletionSmall
	}
	return CompletionOff
}

// DefaultModels returns the built-in tiers with HARNESS_MODEL_* overrides applied.
func DefaultModels() Models { return defaultModels() }

func defaultModels() Models {
	b := BuiltinModels()
	return Models{
		Orchestrator: envOr("HARNESS_MODEL_ORCHESTRATOR", b.Orchestrator),
		Fast:         envOr("HARNESS_MODEL_FAST", b.Fast),
		Balanced:     envOr("HARNESS_MODEL_BALANCED", b.Balanced),
		Deep:         envOr("HARNESS_MODEL_DEEP", b.Deep),
		Small:        strings.TrimSpace(os.Getenv("HARNESS_MODEL_COMPLETION")),
		TierPolicy:   TierPolicyAuto,
	}
}

// BuiltinModels returns the compiled-in tiers, with no environment applied: what
// a setting falls back to once its HARNESS_MODEL_* value is removed.
func BuiltinModels() Models {
	return Models{
		Orchestrator: "claude-sonnet-5-5",
		Fast:         "claude-haiku-5-5",
		Balanced:     "claude-sonnet-5-5",
		Deep:         "claude-opus-5-5",
		TierPolicy:   TierPolicyAuto,
	}
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

type Config struct {
	APIKey          string
	BaseURL         string
	OctoKey         string
	OpenCodeAPIKey  string
	OpenCodeBaseURL string
	OpenCodeSDK     string
	Model           string
	DataDir         string
	Workspace       string
	RemoteBases     []string
	PluginDirs      []string
	// NoBuiltinPlugins skips the plugins embedded in the binary
	// (--no-builtin-plugins, HARNESS_NO_BUILTIN_PLUGINS=1).
	NoBuiltinPlugins bool
	// ExitOnStdinClose makes `harness serve` shut down gracefully when its
	// standard input reaches EOF, so a harness started by a desktop app does not
	// outlive it (--exit-on-stdin-close, HARNESS_EXIT_ON_STDIN_CLOSE=1; off by default).
	ExitOnStdinClose bool
	// APIToken is the bearer token the bridge's /v1 routes require
	// (HARNESS_API_TOKEN); empty means serve generates one. NoAPIToken turns
	// the check off (--no-api-token, HARNESS_NO_API_TOKEN=1: tests and scripts).
	APIToken   string
	NoAPIToken bool
	MaxTurns   int
	Stream     bool
	// PromptCaching adds cache_control breakpoints to Messages requests
	// (HARNESS_PROMPT_CACHING, default true). Turn it off for a gateway that
	// rejects the field.
	PromptCaching bool
	// Limits cap what tool results and sub-agent reports put into model context
	// (HARNESS_MAX_TOOL_RESULT_BYTES, HARNESS_MAX_REPORT_BYTES,
	// HARNESS_READ_FILE_LINES).
	Limits tools.Limits
	Models Models
	// EnvFromFile names the variables harness.env supplied (set by the serve
	// command, used by the settings API to tell them from the environment's own).
	EnvFromFile []string
	// ACPIdle is how long an ACP-run orchestrator's agent process may sit idle
	// before it is shut down (HARNESS_ACP_IDLE, a Go duration such as 90s or
	// 30m; default 30m).
	ACPIdle time.Duration
	// MaxRunningSessions caps the turns of main sessions running at once on this machine, across projects
	// (HARNESS_MAX_RUNNING_SESSIONS, 1-32; default 6). A project's own cap is its sessions.max_running setting.
	MaxRunningSessions int
	// RouteTimeout bounds the router's route call that picks who does a
	// delegated task (HARNESS_ROUTE_TIMEOUT, a Go duration; default 2500ms).
	RouteTimeout time.Duration
	// ContextWindows are per-model context sizes in tokens
	// (HARNESS_CONTEXT_WINDOWS="model=tokens,..."), on top of the built-in table.
	ContextWindows ContextWindows
	// OllamaBaseURL is the local or remote Ollama server URL used by the
	// dedicated small inline-completion tier (HARNESS_OLLAMA_BASE_URL; default
	// DefaultOllamaBaseURL).
	OllamaBaseURL string
	// CompletionMode is the global inline-completion mode (HARNESS_COMPLETION_MODE:
	// "off" or "small", default "off").
	CompletionMode string
}

func Load() (Config, error) {
	sdkRaw := strings.TrimSpace(os.Getenv("OPENCODE_SDK"))
	if !ValidOpenCodeSDK(sdkRaw) {
		return Config{}, fmt.Errorf("OPENCODE_SDK: want auto, anthropic or openai, got %q", sdkRaw)
	}
	cfg := Config{
		APIKey:          os.Getenv("ANTHROPIC_API_KEY"),
		BaseURL:         os.Getenv("ANTHROPIC_BASE_URL"),
		OctoKey:         os.Getenv("HARNESS_OCTO_KEY"),
		OpenCodeAPIKey:  strings.TrimSpace(os.Getenv("OPENCODE_API_KEY")),
		OpenCodeBaseURL: ResolveOpenCodeBaseURL(os.Getenv("OPENCODE_BASE_URL")),
		OpenCodeSDK:     NormalizeOpenCodeSDK(sdkRaw),
		OllamaBaseURL:   envOr("HARNESS_OLLAMA_BASE_URL", DefaultOllamaBaseURL),
		CompletionMode:  DefaultCompletionMode(),
		DataDir:         defaultDataDir,
		MaxTurns:        defaultMaxTurns,
		Stream:          true,
		Models:          defaultModels(),
		ACPIdle:         DefaultACPIdle,

		MaxRunningSessions: DefaultMaxRunningSessions,

		PromptCaching: true,
		Limits: tools.Limits{
			ResultBytes: tools.DefaultMaxResultBytes,
			ReportBytes: tools.DefaultMaxReportBytes,
			ReadLines:   tools.DefaultReadFileLines,
		},
	}
	windows, err := ParseContextWindows(os.Getenv("HARNESS_CONTEXT_WINDOWS"))
	if err != nil {
		return Config{}, fmt.Errorf("HARNESS_CONTEXT_WINDOWS: %w", err)
	}
	cfg.ContextWindows = windows
	for _, d := range filepath.SplitList(os.Getenv("HARNESS_PLUGINS_DIR")) {
		if d != "" {
			cfg.PluginDirs = append(cfg.PluginDirs, d)
		}
	}
	if v := os.Getenv("HARNESS_NO_BUILTIN_PLUGINS"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("HARNESS_NO_BUILTIN_PLUGINS: want bool, got %q", v)
		}
		cfg.NoBuiltinPlugins = b
	}
	if v := os.Getenv("HARNESS_NO_API_TOKEN"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("HARNESS_NO_API_TOKEN: want bool, got %q", v)
		}
		cfg.NoAPIToken = b
	}
	cfg.APIToken = strings.TrimSpace(os.Getenv("HARNESS_API_TOKEN"))
	if v := os.Getenv("HARNESS_DATA_DIR"); v != "" {
		cfg.DataDir = v
	}
	if v := os.Getenv("HARNESS_MAX_TURNS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return Config{}, fmt.Errorf("HARNESS_MAX_TURNS: want positive integer, got %q", v)
		}
		cfg.MaxTurns = n
	}
	if v := os.Getenv("HARNESS_MAX_RUNNING_SESSIONS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > MaxRunningSessionsLimit {
			return Config{}, fmt.Errorf("HARNESS_MAX_RUNNING_SESSIONS: want an integer from 1 to %d, got %q", MaxRunningSessionsLimit, v)
		}
		cfg.MaxRunningSessions = n
	}
	if v := os.Getenv("HARNESS_ACP_IDLE"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("HARNESS_ACP_IDLE: want a positive duration such as 90s or 30m, got %q", v)
		}
		cfg.ACPIdle = d
	}
	if v := os.Getenv("HARNESS_ROUTE_TIMEOUT"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			return Config{}, fmt.Errorf("HARNESS_ROUTE_TIMEOUT: want a positive duration such as 500ms or 4s, got %q", v)
		}
		cfg.RouteTimeout = d
	}
	if v := os.Getenv("HARNESS_STREAM"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("HARNESS_STREAM: want bool, got %q", v)
		}
		cfg.Stream = b
	}
	if v := os.Getenv("HARNESS_PROMPT_CACHING"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("HARNESS_PROMPT_CACHING: want bool, got %q", v)
		}
		cfg.PromptCaching = b
	}
	for _, c := range []struct {
		env string
		dst *int
	}{
		{"HARNESS_MAX_TOOL_RESULT_BYTES", &cfg.Limits.ResultBytes},
		{"HARNESS_MAX_REPORT_BYTES", &cfg.Limits.ReportBytes},
		{"HARNESS_READ_FILE_LINES", &cfg.Limits.ReadLines},
	} {
		v := os.Getenv(c.env)
		if v == "" {
			continue
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return Config{}, fmt.Errorf("%s: want positive integer, got %q", c.env, v)
		}
		*c.dst = n
	}
	return cfg, nil
}

// KeySource holds the Messages API key of a running process: the key the
// settings screen writes replaces it without a restart. Safe for concurrent use.
type KeySource struct{ v atomic.Pointer[string] }

// NewKeySource starts with the given key (may be empty).
func NewKeySource(initial string) *KeySource {
	k := &KeySource{}
	k.Set(initial)
	return k
}

// Get returns the current key; "" when none is set.
func (k *KeySource) Get() string {
	if k == nil {
		return ""
	}
	if p := k.v.Load(); p != nil {
		return *p
	}
	return ""
}

// Set replaces the key.
func (k *KeySource) Set(key string) { k.v.Store(&key) }

// NoBuiltinLoopMessage is the one error every request that needs the built-in
// agent loop ends with while no API key or router is configured.
const NoBuiltinLoopMessage = "No API key is configured for the built-in agent loop. " +
	"Set ANTHROPIC_API_KEY (or a router), or choose an ACP agent for this project."

// NoOpenCodeMessage explains why an opencode:<model> request cannot run without
// an OpenCode API key.
const NoOpenCodeMessage = "No OpenCode API key is configured. Set OPENCODE_API_KEY in Settings."

// DefaultAPIHost is the host of the Anthropic API, the base URL used when none
// is configured.
const DefaultAPIHost = "api.anthropic.com"

// BuiltinLoop reports whether the built-in agent loop (the Messages API) is
// available, decided from configuration alone, never by calling anything: an
// API key is set, or an Octo key is set, or a base URL names a host other than
// the default Anthropic API (a router or gateway that holds the credentials).
// The reason is empty when available and NoBuiltinLoopMessage otherwise.
func (c Config) BuiltinLoop() (available bool, reason string) {
	if c.APIKey != "" || c.OctoKey != "" || customBaseURL(c.BaseURL) {
		return true, ""
	}
	return false, NoBuiltinLoopMessage
}

// OpenCodeReady reports whether direct OpenCode API requests (opencode:<model>)
// can run from configuration alone (an OPENCODE_API_KEY is configured).
func (c Config) OpenCodeReady() (available bool, reason string) {
	if strings.TrimSpace(c.OpenCodeAPIKey) != "" {
		return true, ""
	}
	return false, NoOpenCodeMessage
}

func customBaseURL(base string) bool {
	if base == "" {
		return false
	}
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" {
		return false
	}
	return u.Hostname() != DefaultAPIHost
}

// ResolveDataDir is the data directory before the settings file is read: the
// flag value when given, else HARNESS_DATA_DIR, else the default. (harness.env
// lives in it, so it cannot move it.)
func ResolveDataDir(flagValue string) string {
	if flagValue != "" {
		return flagValue
	}
	if v := os.Getenv("HARNESS_DATA_DIR"); v != "" {
		return v
	}
	return defaultDataDir
}
