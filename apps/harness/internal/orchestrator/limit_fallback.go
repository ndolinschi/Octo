package orchestrator

import (
	"fmt"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
)

const maxLimitFallbackHops = 3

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

func limitFallbackHandoff(fromLabel string) string {
	who := strings.TrimSpace(fromLabel)
	if who == "" {
		who = "The previous agent"
	}
	r := []rune(who)
	if len(r) > 80 {
		who = string(r[:80])
	}
	return fmt.Sprintf(
		"[Octo handoff: %s stopped part way because of its usage limit. "+
			"Files in the working tree may already contain its partial edits — "+
			"check `git status` and the Changes tab before editing. "+
			"The request below must be continued, not restarted.]",
		who,
	)
}
