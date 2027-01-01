package orchestrator

import (
	"context"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/gitx"
	"github.com/ndolinschi/Octo/apps/harness/internal/limitfallback"
)

type gitxHandoff struct{}

func (gitxHandoff) Run(ctx context.Context, dir string, args ...string) ([]byte, error) {
	return gitx.Run(ctx, dir, args...)
}

func (rt *runtime) limitHandoffBlock(ctx context.Context, fromLabel string, le *limitError) string {
	repo := ""
	for _, f := range rt.folders {
		if gitx.IsRepo(ctx, f.Path) {
			if top, err := gitx.TopLevel(ctx, f.Path); err == nil {
				repo = top
				break
			}
		}
	}
	goal := strings.TrimSpace(rt.request)
	if rt.taskID != "" {
		if t, err := rt.db.Task(ctx, rt.taskID); err == nil {
			if g := strings.TrimSpace(t.Goal); g != "" {
				goal = g
			} else if title := strings.TrimSpace(t.Title); title != "" {
				goal = title
			}
		}
	}
	progress := ""
	if orch, err := rt.db.Orchestrator(ctx); err == nil {
		if msgs, err := rt.db.Messages(ctx, orch.ID); err == nil && len(msgs) > 0 {
			if recap, err := rt.recap(ctx, orch.ID, msgs[:len(msgs)-1]); err == nil {
				progress = recap
			}
		}
	}
	reason := "usage limit"
	var resets *time.Time
	if le != nil {
		if le.reason != "" {
			reason = le.reason
		}
		resets = le.resetsAt
	}
	return limitfallback.Build(ctx, gitxHandoff{}, limitfallback.Params{
		FromLabel:   fromLabel,
		Goal:        goal,
		Progress:    progress,
		LimitReason: reason,
		ResetsAt:    resets,
		RepoDir:     repo,
	})
}
