package extensions

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

// APIVersion is the only supported plugin manifest schema version.
const APIVersion = "octo.plugin/v1"

// Supported plugin permission identifiers.
const (
	PermMiddlewareHTTPRequest    = "middleware:http.request"
	PermMiddlewareHTTPResponse   = "middleware:http.response"
	PermMiddlewareRPCRequest     = "middleware:rpc.request"
	PermMiddlewareRPCResponse    = "middleware:rpc.response"
	PermMiddlewareBeforeTurn     = "middleware:harness.beforeTurn"
	PermMiddlewareAfterTurn      = "middleware:harness.afterTurn"
	PermMiddlewareBeforeToolCall = "middleware:harness.beforeToolCall"
	PermMiddlewareAfterToolCall  = "middleware:harness.afterToolCall"
	PermMiddlewareHardGate       = "middleware:hardGate"
	PermEventsSubscribe          = "events:subscribe"
	PermEventsEmit               = "events:emit"
	PermUISlots                  = "ui:slots"
	PermUIToast                  = "ui:toast"
	PermUIModal                  = "ui:modal"
	PermUIPanel                  = "ui:panel"
	PermConfigRead               = "config:read"
	PermConfigWrite              = "config:write"
	PermRPCHandle                = "rpc:handle"
	PermToolsProvide             = "tools:provide"
)

var (
	pluginIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$`)
	panelIDPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	semverPattern   = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$`)

	reservedPluginIDs = map[string]bool{
		"subscription-agents": true,
		"system":              true,
		"core":                true,
	}

	allowedPermissions = map[string]bool{
		PermMiddlewareHTTPRequest:    true,
		PermMiddlewareHTTPResponse:   true,
		PermMiddlewareRPCRequest:     true,
		PermMiddlewareRPCResponse:    true,
		PermMiddlewareBeforeTurn:     true,
		PermMiddlewareAfterTurn:      true,
		PermMiddlewareBeforeToolCall: true,
		PermMiddlewareAfterToolCall:  true,
		PermMiddlewareHardGate:       true,
		PermEventsSubscribe:          true,
		PermEventsEmit:               true,
		PermUISlots:                  true,
		PermUIToast:                  true,
		PermUIModal:                  true,
		PermUIPanel:                  true,
		PermConfigRead:               true,
		PermConfigWrite:              true,
		PermRPCHandle:                true,
		PermToolsProvide:             true,
	}

	allowedSlots = map[string]bool{
		"sidebar.section":  true,
		"header.actions":   true,
		"chat.tool.result": true,
		"chat.turn.footer": true,
		"dock.panel":       true,
		"settings.plugin":  true,
	}
)

// Manifest describes a .zip-installed Octo plugin (plugin.json).
type Manifest struct {
	APIVersion       string           `json:"apiVersion"`
	ID               string           `json:"id"`
	Name             string           `json:"name"`
	Version          string           `json:"version"`
	Description      string           `json:"description,omitempty"`
	Author           string           `json:"author,omitempty"`
	Permissions      []string         `json:"permissions"`
	Backend          *BackendSpec     `json:"backend,omitempty"`
	Frontend         *FrontendSpec    `json:"frontend,omitempty"`
	SubscribedEvents []string         `json:"subscribedEvents,omitempty"`
	MiddlewareHooks  []HookSpec       `json:"middlewareHooks,omitempty"`
	Modes            []modes.ModeSpec `json:"modes,omitempty"`
	Tools            []ToolSpec       `json:"tools,omitempty"`
}

// BackendSpec configures a plugin's isolated subprocess runtime.
type BackendSpec struct {
	Runtime      string         `json:"runtime"`
	Command      string         `json:"command"`
	Args         []string       `json:"args,omitempty"`
	TimeoutMs    int            `json:"timeoutMs,omitempty"`
	ConfigSchema string         `json:"configSchema,omitempty"`
	Defaults     map[string]any `json:"defaults,omitempty"`
}

// FrontendSpec configures a plugin's ESM entrypoint, CSS, and UI slots/panels.
type FrontendSpec struct {
	Entry  string      `json:"entry"`
	Styles []string    `json:"styles,omitempty"`
	Slots  []string    `json:"slots,omitempty"`
	Panels []PanelSpec `json:"panels,omitempty"`
}

// PanelSpec declares a custom dock panel provided by the plugin frontend.
type PanelSpec struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Icon  string `json:"icon,omitempty"`
}

// HookSpec declares a middleware hook subscribed by the plugin backend.
type HookSpec struct {
	Hook      string              `json:"hook"`
	Priority  int                 `json:"priority,omitempty"`
	TimeoutMs int                 `json:"timeoutMs,omitempty"`
	FailMode  middleware.FailMode `json:"failMode,omitempty"`
}

// HasPermission reports whether m declares perm.
func (m Manifest) HasPermission(perm string) bool {
	return slices.Contains(m.Permissions, perm)
}

// EnsureNonNilSlices normalizes nil slices to empty slices so JSON marshaling
// never emits null for array fields.
func (m *Manifest) EnsureNonNilSlices() {
	if m.Permissions == nil {
		m.Permissions = []string{}
	}
	if m.SubscribedEvents == nil {
		m.SubscribedEvents = []string{}
	}
	if m.MiddlewareHooks == nil {
		m.MiddlewareHooks = []HookSpec{}
	}
	if m.Backend != nil && m.Backend.Args == nil {
		m.Backend.Args = []string{}
	}
	if m.Frontend != nil {
		if m.Frontend.Styles == nil {
			m.Frontend.Styles = []string{}
		}
		if m.Frontend.Slots == nil {
			m.Frontend.Slots = []string{}
		}
		if m.Frontend.Panels == nil {
			m.Frontend.Panels = []PanelSpec{}
		}
	}
}

// ParseAndValidate decodes and strictly validates plugin.json bytes against
// rootDir (when non-empty, verifying referenced backend/frontend files exist
// inside rootDir without symlink escapes).
func ParseAndValidate(data []byte, rootDir string) (Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return Manifest{}, fmt.Errorf("%w: invalid JSON: %v", ErrManifestInvalid, err)
	}
	if m.APIVersion != APIVersion {
		return Manifest{}, fmt.Errorf("%w: apiVersion must be %q", ErrManifestInvalid, APIVersion)
	}
	if err := validatePluginID(m.ID); err != nil {
		return Manifest{}, err
	}
	if err := validateName(m.Name); err != nil {
		return Manifest{}, err
	}
	if !semverPattern.MatchString(m.Version) {
		return Manifest{}, fmt.Errorf("%w: version %q must be valid SemVer", ErrManifestInvalid, m.Version)
	}
	if err := validatePermissions(m.Permissions); err != nil {
		return Manifest{}, err
	}
	if m.Backend != nil {
		if err := validateBackend(m.Backend, rootDir); err != nil {
			return Manifest{}, err
		}
	}
	if m.Frontend != nil {
		if err := validateFrontend(&m, rootDir); err != nil {
			return Manifest{}, err
		}
	}
	if len(m.SubscribedEvents) > 0 && !m.HasPermission(PermEventsSubscribe) {
		return Manifest{}, fmt.Errorf("%w: subscribedEvents requires %q permission", ErrManifestInvalid, PermEventsSubscribe)
	}
	for _, pat := range m.SubscribedEvents {
		if !eventbus.ValidTopicPattern(pat) {
			return Manifest{}, fmt.Errorf("%w: invalid subscribedEvents pattern %q", ErrManifestInvalid, pat)
		}
	}
	if err := validateHooks(&m); err != nil {
		return Manifest{}, err
	}
	if err := validateModes(&m); err != nil {
		return Manifest{}, err
	}
	if err := validateTools(&m); err != nil {
		return Manifest{}, err
	}
	if permErrs := ValidatePermissions(m, rootDir); len(permErrs) > 0 {
		return Manifest{}, fmt.Errorf("%w: %s", ErrManifestInvalid, strings.Join(permErrs, "; "))
	}
	m.EnsureNonNilSlices()
	return m, nil
}
