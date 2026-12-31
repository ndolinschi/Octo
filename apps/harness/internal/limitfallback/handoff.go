// Package limitfallback builds deterministic handoff context when the harness
// continues an orchestrator turn on another agent after a usage limit.
package limitfallback

import (
	"bytes"
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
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

// gitPathspec limits diff and untracked listings; sensitive paths must not leave the harness.
var gitPathspec = []string{
	".",
	":(exclude,glob)**/.env",
	":(exclude,glob)**/.env.*",
	":(exclude,glob)**/*.pem",
	":(exclude,glob)**/*.key",
	":(exclude,glob)**/id_rsa*",
	":(exclude,glob)**/id_ed25519*",
	":(exclude,glob)**/*.p12",
	":(exclude,glob)**/*.pfx",
	":(exclude,glob)**/credentials*.json",
	":(exclude,glob)**/.npmrc",
	":(exclude,glob)**/.netrc",
	":(exclude,glob)**/package-lock.json",
	":(exclude,glob)**/pnpm-lock.yaml",
	":(exclude,glob)**/yarn.lock",
	":(exclude,glob)**/Cargo.lock",
	":(exclude,glob)**/go.sum",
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
	statArgs := append([]string{"diff", "HEAD", "--stat", "--"}, gitPathspec...)
	if stat, err := git.Run(ctx, dir, statArgs...); err == nil {
		if s := strings.TrimSpace(diag.Scrub(string(stat))); s != "" {
			b.WriteString("Diff stat:\n")
			b.WriteString(s)
			b.WriteString("\n\n")
		}
	}
	if untracked := listUntracked(ctx, git, dir); len(untracked) > 0 {
		b.WriteString("Untracked files:\n")
		for _, name := range untracked {
			b.WriteString(name)
			b.WriteByte('\n')
		}
		b.WriteByte('\n')
	}
	diffArgs := append([]string{"diff", "HEAD", "--no-ext-diff", "--no-color", "--"}, gitPathspec...)
	patch, err := git.Run(ctx, dir, diffArgs...)
	if err != nil || len(bytes.TrimSpace(patch)) == 0 {
		return
	}
	patch = bytes.TrimSpace(patch)
	scrubbed := []byte(diag.Scrub(string(patch)))
	b.WriteString("Diff:\n")
	if len(scrubbed) > cap {
		b.Write(clipUTF8(scrubbed, cap))
		b.WriteString("\n\n[Octo: diff truncated at " + fmt.Sprint(cap) + " bytes]\n")
		return
	}
	b.Write(scrubbed)
	b.WriteByte('\n')
}

func listUntracked(ctx context.Context, git Git, dir string) []string {
	args := append([]string{"ls-files", "--others", "--exclude-standard", "--"}, gitPathspec...)
	out, err := git.Run(ctx, dir, args...)
	if err != nil {
		return nil
	}
	var names []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			names = append(names, line)
		}
	}
	sort.Strings(names)
	return names
}

func clipUTF8(b []byte, max int) []byte {
	if len(b) <= max {
		return b
	}
	cut := b[:max]
	for len(cut) > 0 && !utf8.Valid(cut) {
		cut = cut[:len(cut)-1]
	}
	return cut
}
