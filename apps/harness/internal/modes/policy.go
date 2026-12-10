package modes

import (
	"path"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

// PolicyDecision is the outcome of evaluating a ModeSpec's ToolPolicy.
type PolicyDecision string

const (
	DecisionUnmatched PolicyDecision = ""
	DecisionAllow     PolicyDecision = "allow"
	DecisionAsk       PolicyDecision = "ask"
	DecisionDeny      PolicyDecision = "deny"
)

// EvaluatePolicy evaluates p against a tool call's canonical kind and optional
// workspace-relative path.
//
// Precedence:
//  1. Higher specificity wins: path-scoped entry (+2) > unscoped (+0),
//     and specific toolKind (+1) > wildcard "*"/empty (+0).
//  2. Equal-specificity ties break: deny > ask > allow.
//  3. Unmatched calls return DecisionUnmatched so callers fall back to baseMode.
func EvaluatePolicy(p *ToolPolicy, kind middleware.ToolKind, targetPath string) (PolicyDecision, string) {
	if p == nil {
		return DecisionUnmatched, ""
	}
	normPath := normalizePath(targetPath)

	bestSpec := -1
	bestRank := 0
	bestDecision := DecisionUnmatched
	bestReason := ""

	consider := func(entries []ToolPolicyEntry, dec PolicyDecision, rank int) {
		for _, e := range entries {
			spec, ok := matchPolicyEntry(e, kind, normPath)
			if !ok {
				continue
			}
			if spec > bestSpec || (spec == bestSpec && rank > bestRank) {
				bestSpec = spec
				bestRank = rank
				bestDecision = dec
				bestReason = strings.TrimSpace(e.Reason)
			}
		}
	}

	consider(p.Allow, DecisionAllow, 1)
	consider(p.Ask, DecisionAsk, 2)
	consider(p.Deny, DecisionDeny, 3)

	return bestDecision, bestReason
}

func matchPolicyEntry(e ToolPolicyEntry, kind middleware.ToolKind, normPath string) (specificity int, ok bool) {
	switch {
	case e.ToolKind == "" || e.ToolKind == "*":
		// Wildcard toolKind: specificity +0.
	case middleware.ToolKind(e.ToolKind) == kind:
		specificity += 1
	default:
		return 0, false
	}

	if len(e.Paths) == 0 {
		return specificity, true
	}
	if normPath == "" {
		return 0, false
	}
	for _, pat := range e.Paths {
		if MatchGlob(pat, normPath) {
			return specificity + 2, true
		}
	}
	return 0, false
}

func normalizePath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	p = strings.TrimPrefix(p, "/")
	if p == "" || p == "." {
		return ""
	}
	return path.Clean(p)
}

// MatchGlob matches target against pattern supporting `*`, `?`, and `**`.
// If pattern contains no `/`, it matches against BOTH the full normalized path
// and the basename so patterns like `*.md` and `*_test.*` work at any depth.
func MatchGlob(pattern, target string) bool {
	pat := strings.ReplaceAll(strings.TrimSpace(pattern), "\\", "/")
	for strings.HasPrefix(pat, "./") {
		pat = strings.TrimPrefix(pat, "./")
	}
	pat = strings.TrimPrefix(pat, "/")
	tgt := normalizePath(target)
	if pat == "" || tgt == "" {
		return false
	}
	if !strings.Contains(pat, "/") {
		if matchSegment(pat, tgt) || matchSegment(pat, path.Base(tgt)) {
			return true
		}
		return false
	}
	return matchSegments(strings.Split(pat, "/"), strings.Split(tgt, "/"))
}

func matchSegments(patSegs, tgtSegs []string) bool {
	if len(patSegs) == 0 {
		return len(tgtSegs) == 0
	}
	if patSegs[0] == "**" {
		// "**" matches zero or more path segments.
		if matchSegments(patSegs[1:], tgtSegs) {
			return true
		}
		if len(tgtSegs) > 0 {
			return matchSegments(patSegs, tgtSegs[1:])
		}
		return false
	}
	if len(tgtSegs) == 0 {
		return false
	}
	if !matchSegment(patSegs[0], tgtSegs[0]) {
		return false
	}
	return matchSegments(patSegs[1:], tgtSegs[1:])
}

// matchSegment matches a single path segment (or flat pattern without `/`)
// supporting `*` (zero or more non-`/` characters) and `?` (one non-`/` char).
func matchSegment(pat, str string) bool {
	pi, si := 0, 0
	starIdx, matchIdx := -1, 0
	for si < len(str) {
		switch {
		case pi < len(pat) && (pat[pi] == '?' || pat[pi] == str[si]):
			pi++
			si++
		case pi < len(pat) && pat[pi] == '*':
			starIdx = pi
			matchIdx = si
			pi++
		case starIdx != -1:
			pi = starIdx + 1
			matchIdx++
			si = matchIdx
		default:
			return false
		}
	}
	for pi < len(pat) && pat[pi] == '*' {
		pi++
	}
	return pi == len(pat)
}
