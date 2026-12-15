package project

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/memory"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/projcfg"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

type FolderInput struct {
	Path  string `json:"path"`
	Label string `json:"label"`
}

// Input is a create or partial-update body; nil means "not provided".
type Input struct {
	Name         *string        `json:"name"`
	Description  *string        `json:"description"`
	Instructions *string        `json:"instructions"`
	Folders      *[]FolderInput `json:"folders"`
	Models       *config.Models `json:"models"`
	// ForceUnverified is accepted and ignored: a project is never refused for a
	// model whose agent is not ready, so there is nothing to force. Kept so an
	// older client's body still decodes.
	ForceUnverified bool `json:"force_unverified"`
	MaxDepth        *int `json:"max_depth"`
	// BudgetUSD is the project's spend cap; JSON null removes it.
	BudgetUSD OptionalFloat `json:"budget_usd"`
	// Access is "supervised", "accept_edits" or "full" (v7 approvals).
	Access *string `json:"access"`
	// Memory is the project's memory setting (context mode, window size).
	Memory *memory.Settings `json:"memory"`
	// Network is "off" (default) or "on": whether agents get web_fetch.
	// NetworkPrivate lets web_fetch reach private and loopback addresses.
	Network        *string `json:"network"`
	NetworkPrivate *bool   `json:"network_private"`
	// Mode is the project's default mode: "agent" (default), "ask" or "plan".
	Mode *string `json:"mode"`
	// Commands are the project's named commands (decision 68); a patch replaces the whole list.
	Commands *[]projcfg.Command `json:"commands"`
	// Review is the project's review configuration; a patch replaces it as a whole (missing fields take their defaults).
	Review *projcfg.ReviewConfig `json:"review"`
	// SessionSettings is the sessions setting (max_running 1-8, default_workspace, coordination); a patch sets the
	// fields it carries.
	SessionSettings *projectstore.SessionsSettings `json:"session_settings"`
	// CodeMode toggles Code Mode for the project (false by default).
	CodeMode *bool `json:"code_mode"`
}

// OptionalFloat distinguishes an absent JSON field from an explicit null.
type OptionalFloat struct {
	Set   bool
	Value *float64
}

func (o *OptionalFloat) UnmarshalJSON(b []byte) error {
	o.Set = true
	if string(b) == "null" {
		o.Value = nil
		return nil
	}
	var v float64
	if err := json.Unmarshal(b, &v); err != nil {
		return fmt.Errorf("budget_usd must be a number or null")
	}
	o.Value = &v
	return nil
}

func validBudget(o OptionalFloat) error {
	if o.Set && o.Value != nil && (!(*o.Value > 0) || math.IsInf(*o.Value, 0)) {
		return invalid("budget_usd must be greater than 0, or null to remove the budget")
	}
	return nil
}

func validAccess(a *string) error {
	if a != nil && *a != projectstore.AccessSupervised && *a != projectstore.AccessAcceptEdits && *a != projectstore.AccessFull {
		return invalid("access must be %q, %q or %q", projectstore.AccessSupervised, projectstore.AccessAcceptEdits, projectstore.AccessFull)
	}
	return nil
}

func validNetwork(n *string) error {
	if n != nil && *n != projectstore.NetworkOff && *n != projectstore.NetworkOn {
		return invalid("network must be %q or %q", projectstore.NetworkOff, projectstore.NetworkOn)
	}
	return nil
}

func validDepth(n int) error {
	if n < 1 || n > config.MaxDepthLimit {
		return invalid("max_depth must be between 1 and %d", config.MaxDepthLimit)
	}
	return nil
}

// mergeModels overlays the non-empty entries of over onto base.
func mergeModels(base config.Models, over *config.Models) (config.Models, error) {
	if over == nil {
		return base, nil
	}
	if over.TierPolicy != "" && !config.ValidTierPolicy(over.TierPolicy) {
		return base, invalid("models.tier_policy must be auto, ceiling or fixed")
	}
	for dst, src := range map[*string]string{
		&base.Orchestrator: over.Orchestrator, &base.Fast: over.Fast,
		&base.Balanced: over.Balanced, &base.Deep: over.Deep, &base.TierPolicy: over.TierPolicy, &base.Side: over.Side, &base.Small: over.Small,
	} {
		if src != "" {
			*dst = src
		}
	}
	switch over.Completion {
	case "":
	case config.CompletionOff:
		base.Completion = ""
	default:
		base.Completion = over.Completion
	}
	switch over.Judge {
	case "":
	case config.JudgeAuto:
		base.Judge = ""
	default:
		base.Judge = over.Judge
	}
	if over.AutoCandidates != nil {
		// An empty list clears the restriction.
		base.AutoCandidates = slices.Clone(over.AutoCandidates)
	}
	if over.LimitFallback != nil {
		// An empty list disables automatic limit fallback.
		base.LimitFallback = slices.Clone(over.LimitFallback)
	}
	return base, nil
}

// alignSessionModels aligns omitted tier slots (fast, balanced, deep) and any
// stale cross-provider side override to the selected ACP agent or OpenCode model
// when orchestrator is explicitly set, so projects run under a single provider
// unless tiers are explicitly overridden.
func alignSessionModels(merged config.Models, over *config.Models) config.Models {
	if over == nil || over.Orchestrator == "" {
		return merged
	}
	if id, _, ok := plugins.ParseACPRef(merged.Orchestrator); ok {
		ref := plugins.ACPPrefix + id
		sameProvider := func(v string) bool {
			tid, _, tok := plugins.ParseACPRef(v)
			return tok && tid == id
		}
		if over.Fast == "" && !sameProvider(merged.Fast) {
			merged.Fast = ref
		}
		if over.Balanced == "" && !sameProvider(merged.Balanced) {
			merged.Balanced = ref
		}
		if over.Deep == "" && !sameProvider(merged.Deep) {
			merged.Deep = ref
		}
		if over.Side == "" && merged.Side != "" && !sameProvider(merged.Side) {
			merged.Side = ref
		}
		return merged
	}
	if _, ok := config.ParseOpenCodeModel(merged.Orchestrator); ok {
		ref := merged.Orchestrator
		if over.Fast == "" && !config.IsOpenCodeModel(merged.Fast) {
			merged.Fast = ref
		}
		if over.Balanced == "" && !config.IsOpenCodeModel(merged.Balanced) {
			merged.Balanced = ref
		}
		if over.Deep == "" && !config.IsOpenCodeModel(merged.Deep) {
			merged.Deep = ref
		}
		if over.Side == "" && merged.Side != "" && !config.IsOpenCodeModel(merged.Side) {
			merged.Side = ref
		}
		return merged
	}
	return merged
}

// resolveFolders validates paths and assigns unique labels (basename by default).
func resolveFolders(in []FolderInput) ([]projectstore.Folder, error) {
	out := make([]projectstore.Folder, 0, len(in))
	used := make(map[string]bool)
	for _, f := range in {
		if !filepath.IsAbs(f.Path) {
			return nil, invalid("folder path %q must be absolute", f.Path)
		}
		clean := filepath.Clean(f.Path)
		st, err := os.Stat(clean)
		if err != nil || !st.IsDir() {
			return nil, invalid("folder path %q is not an existing directory", f.Path)
		}
		label := f.Label
		if label == "" {
			base := filepath.Base(clean)
			if !validFolderLabel(base) {
				base = "folder"
			}
			label = uniqueLabel(base, used)
		} else {
			if !validFolderLabel(label) {
				return nil, of(KindInvalid, usererr.FolderLabelInvalid(label))
			}
			if used[label] {
				return nil, invalid("duplicate folder label %q", label)
			}
		}
		used[label] = true
		out = append(out, projectstore.Folder{Label: label, Path: clean})
	}
	return out, nil
}

// validFolderLabel reports whether label is a safe single path segment and not
// reserved (such as "@review").
func validFolderLabel(label string) bool {
	if strings.TrimSpace(label) == "" || label != strings.TrimSpace(label) {
		return false
	}
	if label == "." || label == ".." || label == ReviewFolder {
		return false
	}
	if strings.ContainsAny(label, "/\\") {
		return false
	}
	for _, r := range label {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func uniqueLabel(base string, used map[string]bool) string {
	label := base
	for n := 2; used[label]; n++ {
		label = base + "-" + strconv.Itoa(n)
	}
	return label
}
