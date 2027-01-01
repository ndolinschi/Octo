package orchestrator

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

const (
	maxLimitFallbackHops = 3
	maxOverloadRetries   = 3
)

var overloadBackoff = []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second}

type skippedFallback struct {
	Ref    string
	Label  string
	Reason string
}

// selectLimitFallback picks the first entry from list that has not been tried
// in this turn, does not name failedAgentID, and passes check, up to
// min(len(list), maxLimitFallbackHops) hops.
func selectLimitFallback(
	list []string,
	tried map[string]bool,
	failedAgentID string,
	hopsDone int,
	check func(ref string) (label string, ok bool, reason string),
) (next string, ok bool, skipped []skippedFallback) {
	if len(list) == 0 || hopsDone >= min(len(list), maxLimitFallbackHops) {
		return "", false, nil
	}
	for _, ref := range list {
		if tried[ref] {
			continue
		}
		if failedAgentID != "" {
			if id, _, isACP := plugins.ParseACPRef(ref); isACP && id == failedAgentID {
				label, _, _ := check(ref)
				if label == "" {
					label = ref
				}
				skipped = append(skipped, skippedFallback{Ref: ref, Label: label, Reason: "just hit its usage limit"})
				continue
			}
		}
		label, usable, reason := check(ref)
		if label == "" {
			label = ref
		}
		if !usable {
			skipped = append(skipped, skippedFallback{Ref: ref, Label: label, Reason: reason})
			continue
		}
		return ref, true, skipped
	}
	return "", false, skipped
}

func (rt *runtime) now() time.Time {
	if rt.o.opts.Clock != nil {
		return rt.o.opts.Clock()
	}
	return time.Now()
}

func (rt *runtime) resolveFallbackRef(ref string) string {
	if ref == "fast" || ref == "balanced" || ref == "deep" {
		return rt.models.ForTier(ref)
	}
	return ref
}

func (rt *runtime) findAgent(id string) (plugins.Agent, bool) {
	for _, a := range rt.o.agents() {
		if a.ID == id {
			return a, true
		}
	}
	return plugins.Agent{}, false
}

func (rt *runtime) orchestratorRefLabel(ref string) string {
	resolved := rt.resolveFallbackRef(ref)
	if resolved == "" {
		return ref
	}
	if id, _, ok := plugins.ParseACPRef(resolved); ok {
		if a, found := rt.findAgent(id); found && a.Label != "" {
			return a.Label
		}
		return id
	}
	if raw, ok := config.ParseOpenCodeModel(resolved); ok {
		return "OpenCode API (" + raw + ")"
	}
	return resolved
}

func (rt *runtime) checkFallbackCandidate(ref string, now time.Time) (label string, ok bool, reason string) {
	resolved := rt.resolveFallbackRef(ref)
	if resolved == "" {
		return ref, false, "tier is not configured"
	}
	label = rt.orchestratorRefLabel(ref)
	if resolved == rt.effectiveOrchRef() {
		return label, false, "already selected"
	}
	if id, model, isACP := plugins.ParseACPRef(resolved); isACP {
		a, found := rt.findAgent(id)
		switch {
		case !found:
			return label, false, "not installed"
		case a.Unsupported != "":
			return label, false, "not supported"
		case !a.Available:
			if a.VersionTooOld {
				return label, false, "update required"
			}
			return label, false, "not available"
		case a.LoggedIn != nil && !*a.LoggedIn:
			return label, false, "not logged in"
		case a.Limit != nil && (a.Limit.ResetsAt == nil || now.Before(*a.Limit.ResetsAt)):
			if a.Limit.ResetsAt != nil {
				return label, false, "at its usage limit until " + a.Limit.ResetsAt.Local().Format("15:04")
			}
			return label, false, "at its usage limit"
		}
		if _, msg := rt.pickACPAgent(id, model); msg != "" {
			return label, false, "not available"
		}
		return label, true, ""
	}
	if config.IsOpenCodeModel(resolved) {
		if rt.o.openCodeOff() != "" {
			return label, false, "no API key configured"
		}
		return label, true, ""
	}
	if rt.o.builtinOff() != "" {
		return label, false, "no API key or router configured"
	}
	return label, true, ""
}

func (rt *runtime) switchLimitFallback(ctx context.Context, orch *projectstore.Agent, ref string, baseExtra []string, fromLabel string, le *limitError) error {
	resolved := rt.resolveFallbackRef(ref)
	rt.activeOrchModel = resolved
	model := resolved
	if plugins.IsACPRef(resolved) {
		if t, err := rt.acpOrchestratorTarget(); err == nil {
			model = t.recorded()
		}
	}
	c, cancel := dbCtx(ctx)
	updated, err := rt.db.UpdateAgent(c, orch.ID, projectstore.AgentPatch{Model: &model})
	cancel()
	if err != nil {
		return err
	}
	*orch = updated
	rt.publishAgent(events.AgentUpdated, updated)
	if fromLabel != "" {
		rt.extraContextBlocks = append(slices.Clone(baseExtra), rt.limitHandoffBlock(ctx, fromLabel, le))
	} else {
		rt.extraContextBlocks = slices.Clone(baseExtra)
	}
	return nil
}

func acpIDOfRef(resolved string) string {
	id, _, ok := plugins.ParseACPRef(resolved)
	if !ok {
		return ""
	}
	return id
}

func (rt *runtime) runOrchestratorWithFallback(ctx context.Context, orch projectstore.Agent) (agent.Result, error) {
	baseExtra := slices.Clone(rt.extraContextBlocks)
	primaryRef := rt.models.Orchestrator
	primaryLabel := rt.orchestratorRefLabel(primaryRef)
	curRef, curLabel := primaryRef, primaryLabel
	curAgentID := acpIDOfRef(rt.resolveFallbackRef(curRef))
	tried := map[string]bool{}
	hops := 0
	var triedLabels []string
	var primaryResetsAt *time.Time
	var primaryLimitReason string
	overloadAttempts := 0

	check := func(ref string) (string, bool, string) {
		return rt.checkFallbackCandidate(ref, rt.now())
	}

	if len(rt.models.LimitFallback) > 0 && curAgentID != "" && rt.budgetReached(ctx) == nil {
		if a, found := rt.findAgent(curAgentID); found && a.Limit != nil && a.Limit.ResetsAt != nil && rt.now().Before(*a.Limit.ResetsAt) {
			if next, ok, _ := selectLimitFallback(rt.models.LimitFallback, tried, curAgentID, 0, check); ok {
				nextLabel := rt.orchestratorRefLabel(next)
				if sErr := rt.switchLimitFallback(ctx, &orch, next, baseExtra, "", nil); sErr == nil {
					tried[next] = true
					curRef, curLabel = next, nextLabel
					curAgentID = acpIDOfRef(rt.resolveFallbackRef(next))
					hops = 1
					primaryResetsAt = a.Limit.ResetsAt
					triedLabels = append(triedLabels, curLabel)
				}
			}
		}
	}

	for {
		res, err := rt.runOrchestratorOnce(ctx, orch)
		if err == nil {
			if hops > 0 {
				rt.limitFallbackNotice = usererr.LimitFallbackUsed(primaryLabel, curLabel, primaryResetsAt, hops, primaryLimitReason)
			}
			return res, nil
		}
		var le *limitError
		if len(rt.models.LimitFallback) == 0 || ctx.Err() != nil || !errors.As(err, &le) {
			if hops > 0 {
				return agent.Result{}, withFallbackDetails(err, triedLabels, nil)
			}
			return agent.Result{}, err
		}
		if le.overloaded && overloadAttempts < maxOverloadRetries {
			delay := overloadBackoff[min(overloadAttempts, len(overloadBackoff)-1)]
			overloadAttempts++
			if err := sleepCtx(ctx, delay); err != nil {
				return agent.Result{}, err
			}
			continue
		}
		exhaustedOverload := le.overloaded && overloadAttempts >= maxOverloadRetries
		if le.transient && !exhaustedOverload {
			if hops > 0 {
				return agent.Result{}, withFallbackDetails(err, triedLabels, nil)
			}
			return agent.Result{}, err
		}
		if hops == 0 {
			if primaryResetsAt == nil {
				primaryResetsAt = le.resetsAt
			}
			if primaryLimitReason == "" {
				primaryLimitReason = le.reason
			}
		}
		if be := rt.budgetReached(ctx); be != nil {
			if hops > 0 {
				return agent.Result{}, withFallbackDetails(be, triedLabels, nil)
			}
			return agent.Result{}, be
		}
		tried[curRef] = true
		next, ok, skipped := selectLimitFallback(rt.models.LimitFallback, tried, curAgentID, hops, check)
		if !ok {
			return agent.Result{}, withFallbackDetails(err, triedLabels, skipped)
		}
		nextLabel := rt.orchestratorRefLabel(next)
		if sErr := rt.switchLimitFallback(ctx, &orch, next, baseExtra, curLabel, le); sErr != nil {
			return agent.Result{}, withFallbackDetails(err, append(triedLabels, nextLabel), skipped)
		}
		tried[next] = true
		curRef, curLabel = next, nextLabel
		curAgentID = acpIDOfRef(rt.resolveFallbackRef(next))
		hops++
		triedLabels = append(triedLabels, curLabel)
	}
}

func withFallbackDetails(err error, triedLabels []string, skipped []skippedFallback) error {
	var parts []string
	if len(triedLabels) > 0 {
		parts = append(parts, "Fallback tried: "+strings.Join(triedLabels, ", ")+".")
	}
	if len(skipped) > 0 {
		items := make([]string, 0, len(skipped))
		for _, s := range skipped {
			lbl := s.Label
			if lbl == "" {
				lbl = s.Ref
			}
			if s.Reason != "" {
				items = append(items, fmt.Sprintf("%s (%s)", lbl, s.Reason))
			} else {
				items = append(items, lbl)
			}
		}
		parts = append(parts, "Fallback skipped: "+strings.Join(items, "; ")+".")
	}
	if len(parts) == 0 {
		return err
	}
	note := strings.Join(parts, " ")
	if ue := usererr.As(err); ue != nil {
		cp := *ue
		if cp.Details != "" {
			cp.Details += "\n\n" + note
		} else {
			cp.Details = note
		}
		return cp.Caused(err)
	}
	return fmt.Errorf("%w (%s)", err, note)
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
