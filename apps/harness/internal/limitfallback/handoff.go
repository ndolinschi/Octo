// Package limitfallback builds deterministic handoff context when the harness
// continues an orchestrator turn on another agent after a usage limit.
package limitfallback

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"time"
)

// DefaultMaxDiffBytes caps the patch section of a handoff (12 KiB).
const DefaultMaxDiffBytes = 12 * 1024

// Git runs git with a repository working directory. Arguments are argv tokens only.
type Git interface {
	Run(ctx context.Context, dir string, args ...string) ([]byte, error)
}

// Params is everything needed to describe work in progress to the fallback agent.
type Params struct {
	FromLabel    string
	Goal         string
	Progress     string
	LimitReason  string
	ResetsAt     *time.Time
	RepoDir      string
	MaxDiffBytes int
}

// Build returns one text block suitable for extraContextBlocks on the fallback
// prompt. When RepoDir is empty or not a git repo, diff sections are omitted.
func Build(ctx context.Context, git Git, p Params) string {
	capBytes := p.MaxDiffBytes
	if capBytes <= 0 {
		capBytes = DefaultMaxDiffBytes
	}
	from := strings.TrimSpace(p.FromLabel)
	if from == "" {
		from = "The previous agent"
	}
	if r := []rune(from); len(r) > 80 {
		from = string(r[:80])
	}
	limit := strings.TrimSpace(p.LimitReason)
	if limit == "" {
		limit = "usage limit"
	}
	reset := ""
	if p.ResetsAt != nil && !p.ResetsAt.IsZero() {
		reset = fmt.Sprintf(", resets %s", p.ResetsAt.Local().Format("15:04"))
	}
	var b strings.Builder
	fmt.Fprintf(&b, "[Octo handoff: %s stopped because of its %s%s. "+
		"Continue the task below — do not restart from scratch. "+
		"Check `git status` and the Changes tab before editing.]\n\n",
		from, limit, reset)
	if g := strings.TrimSpace(p.Goal); g != "" {
		b.WriteString("Task goal:\n")
		b.WriteString(g)
		b.WriteString("\n\n")
	}
	if prog := strings.TrimSpace(p.Progress); prog != "" {
		b.WriteString("Progress so far:\n")
		b.WriteString(prog)
		b.WriteString("\n\n")
	}
	if git != nil && strings.TrimSpace(p.RepoDir) != "" {
		appendGit(ctx, git, p.RepoDir, capBytes, &b)
	}
	return strings.TrimRight(b.String(), "\n")
}

var diffExcludes = []string{
	":(exclude).env",
	":(exclude).env.*",
	":(exclude)package-lock.json",
	":(exclude)pnpm-lock.yaml",
	":(exclude)yarn.lock",
	":(exclude)Cargo.lock",
	":(exclude)go.sum",
	":(exclude)*.pem",
	":(exclude)*.key",
}

func appendGit(ctx context.Context, git Git, dir string, cap int, b *strings.Builder) {
	branchOut, err := git.Run(ctx, dir, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return
	}
	branch := strings.TrimSpace(string(branchOut))
	if branch != "" && branch != "HEAD" {
		b.WriteString("Branch: ")
		b.WriteString(branch)
		b.WriteString("\n\n")
	}
	statArgs := append([]string{"diff", "--stat", "--"}, ".")
	statArgs = append(statArgs, diffExcludes...)
	if stat, err := git.Run(ctx, dir, statArgs...); err == nil {
		if s := strings.TrimSpace(string(stat)); s != "" {
			b.WriteString("Diff stat:\n")
			b.WriteString(s)
			b.WriteString("\n\n")
		}
	}
	diffArgs := append([]string{"diff", "--no-ext-diff", "--no-color", "--", "."}, diffExcludes...)
	patch, err := git.Run(ctx, dir, diffArgs...)
	if err != nil || len(bytes.TrimSpace(patch)) == 0 {
		return
	}
	patch = bytes.TrimSpace(patch)
	b.WriteString("Diff:\n")
	if len(patch) > cap {
		b.Write(patch[:cap])
		b.WriteString("\n\n[Octo: diff truncated at " + fmt.Sprint(cap) + " bytes]\n")
		return
	}
	b.Write(patch)
	b.WriteByte('\n')
}
