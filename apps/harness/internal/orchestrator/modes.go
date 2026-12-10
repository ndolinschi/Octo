package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// StartOpts are the per-turn choices of a started turn.
type StartOpts struct {
	// SessionID is the main session the turn runs in ("": the project's default session).
	SessionID string
	// Mode overrides the project's mode for this turn ("": the project's).
	Mode string
	// PlanText, when set, is an approved plan pinned at the top of the agent's context.
	PlanText string
	// Command forces the message to run the ACP agent's slash command of that name (used by
	// POST /compact, whose "/compact" is an Octo name the agent also advertises).
	Command string
	// Attachments are the ids of images stored with the message, in order.
	Attachments []string
}

// ErrNotPlan etc: errors of the plan API (mapped by the service).
var (
	ErrNoPlan         = projectstore.ErrNotFound
	ErrPlanNotPending = projectstore.ErrPlanNotPending
)

// approvePrompt is the user message of the turn a plan's approval starts.
const approvePrompt = "The plan above is approved. Carry it out."

// modeNote tells the model what its mode allows (system prompt of the
// built-in orchestrator, and a line in front of an ACP agent's prompt).
func modeNote(mode string) string {
	switch mode {
	case projectstore.ModeAsk:
		return "Mode: ASK. The user wants answers about the project, not changes. You cannot change files, run shell commands " +
			"that write, or delegate. Look things up with list_dir, read_file, glob and read-only commands, then answer. When something " +
			"would need a change, say what it is and tell the user to switch to Agent mode."
	case projectstore.ModePlan:
		return "Mode: PLAN. Investigate read-only (list_dir, read_file, glob, read-only commands), then reply with a concrete plan the " +
			"user can approve: numbered steps, the files involved, how each step is checked, and open questions. Do not change anything " +
			"and do not delegate; once the user approves, the plan is carried out in a separate turn."
	case projectstore.ModeAutopilot:
		return "Mode: AUTOPILOT (read-write). Carry out the user's requirements end-to-end autonomously: edit files, run commands, " +
			"and delegate as needed. Use request_input if you need a decision, missing information, or a secret. When you finish " +
			"(or hit a genuine blocker), clearly summarize what was done and verified."
	}
	return ""
}

func (rt *runtime) modeSection() string {
	var b strings.Builder
	if n := modeNote(rt.effectiveBaseMode()); n != "" {
		b.WriteString("\n" + n + "\n")
	}
	if rt.activeMod != nil && strings.TrimSpace(rt.activeMod.SystemPrompt) != "" {
		b.WriteString("\nMode (" + rt.activeMod.Name + "):\n" + strings.TrimSpace(rt.activeMod.SystemPrompt) + "\n")
	}
	return b.String()
}

// planSection pins an approved plan in the system prompt.
func (rt *runtime) planSection() string {
	if rt.planText == "" {
		return ""
	}
	return "\nApproved plan (pinned; the user approved it, carry it out and report against it):\n" + rt.planText + "\n"
}

// readOnlyMode: ask and plan turns change nothing.
func (rt *runtime) readOnlyMode() bool {
	base := rt.effectiveBaseMode()
	return base == projectstore.ModeAsk || base == projectstore.ModePlan
}

// modeRefusal is the tool error of a refused call.
func (rt *runtime) modeRefusal(what string) string {
	return fmt.Sprintf("Refused: %s is not allowed in %s mode, which is read-only. Say what you would do and ask the user to switch to Agent mode.",
		what, rt.mode)
}

// guardMode enforces read-only modes (ask/plan) and active Mod ToolPolicy rules
// at the tool gate itself (before approvals, so a refused call never raises an
// approval card). When a Mod's ToolPolicy explicitly allows a call (e.g. Docs
// writer allowing *.md under baseMode "plan"), it overrides the read-only block.
func (rt *runtime) guardMode(reg *tools.Registry) {
	hasModPolicy := rt.activeMod != nil && rt.activeMod.ToolPolicy != nil
	if !rt.readOnlyMode() && !hasModPolicy {
		return
	}
	guardOrRefuse := func(toolName, what string) func(tools.Handler) tools.Handler {
		return func(next tools.Handler) tools.Handler {
			return func(ctx context.Context, input json.RawMessage) (string, bool, error) {
				if hasModPolicy {
					dec, reason := rt.modPolicyForTool(toolName, input)
					switch dec {
					case modes.DecisionDeny:
						if reason == "" {
							reason = fmt.Sprintf("Blocked by mode %q policy.", rt.activeMod.Name)
						}
						return reason, true, nil
					case modes.DecisionAllow, modes.DecisionAsk:
						return next(withModDecision(ctx, dec), input)
					}
				}
				if rt.readOnlyMode() {
					return rt.modeRefusal(what), true, nil
				}
				return next(ctx, input)
			}
		}
	}
	reg.Decorate(local.ToolWriteFile, guardOrRefuse(local.ToolWriteFile, "writing files"))
	reg.Decorate(local.ToolEdit, guardOrRefuse(local.ToolEdit, "editing files"))
	reg.Decorate(ToolSpawnAgent, guardOrRefuse(ToolSpawnAgent, "delegating to a sub-agent"))
	for _, name := range []string{ToolWriteNote, ToolSaveNote, ToolDeleteNote} {
		reg.Decorate(name, guardOrRefuse(name, "writing notes"))
	}
	reg.Decorate(local.ToolBash, func(next tools.Handler) tools.Handler {
		return func(ctx context.Context, input json.RawMessage) (string, bool, error) {
			if hasModPolicy {
				dec, reason := rt.modPolicyForTool(local.ToolBash, input)
				switch dec {
				case modes.DecisionDeny:
					if reason == "" {
						reason = fmt.Sprintf("Blocked by mode %q policy.", rt.activeMod.Name)
					}
					return reason, true, nil
				case modes.DecisionAllow, modes.DecisionAsk:
					return next(withModDecision(ctx, dec), input)
				}
			}
			if rt.readOnlyMode() {
				var in struct{ Command string }
				_ = json.Unmarshal(input, &in)
				if !rt.readOnlyCommand(in.Command) {
					return rt.modeRefusal("this shell command (only simple read-only commands such as ls, cat, grep, git status or git diff run)"), true, nil
				}
			}
			return next(ctx, input)
		}
	})
}

var readOnlyGit = map[string]bool{
	"status": true, "log": true, "diff": true, "show": true, "ls-files": true, "rev-parse": true, "blame": true,
	"shortlog": true, "describe": true, "ls-tree": true, "cat-file": true,
}

// ReadOnlyCommand reports whether command is on the small allow-list of shell
// commands that cannot change anything: one simple command, or a pipeline of
// simple commands separated by unquoted single `|` (each stage checked by
// approval.Tokens: no redirection, substitution, expansion, or other operator),
// of known read-only programs given only options known to only read (a
// per-program allow-list, readOnlySpecs). It does not check which paths are
// read; runtime.readOnlyCommand also keeps them inside the project.
func ReadOnlyCommand(command string) bool { return readOnlyCommand(command, nil) }

func readOnlyCommand(command string, paths pathCheck) bool {
	stages, ok := splitReadOnlyPipeline(command)
	if !ok {
		return false
	}
	for _, stage := range stages {
		if _, ok := approval.Tokens(stage); !ok {
			return false
		}
		if !readOnlyWords(shellWords(stage), paths) {
			return false
		}
	}
	return true
}

// splitReadOnlyPipeline splits command on unquoted single `|` pipes, returning
// false on empty stages, `||`, `|&`, or unterminated quotes.
func splitReadOnlyPipeline(command string) ([]string, bool) {
	var stages []string
	start := 0
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(command); i++ {
		c := command[i]
		if escaped {
			escaped = false
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			}
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inDouble = false
			}
			continue
		}
		switch c {
		case '\\':
			escaped = true
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '|':
			if i+1 < len(command) && (command[i+1] == '|' || command[i+1] == '&') {
				return nil, false
			}
			seg := strings.TrimSpace(command[start:i])
			if seg == "" {
				return nil, false
			}
			stages = append(stages, seg)
			start = i + 1
		}
	}
	if inSingle || inDouble || escaped {
		return nil, false
	}
	tail := strings.TrimSpace(command[start:])
	if tail == "" {
		return nil, false
	}
	stages = append(stages, tail)
	return stages, true
}

// --- ACP orchestrators ------------------------------------------------------

// acpModeAllows reports whether a read-only mode lets an ACP permission request through.
func (rt *runtime) acpModeAllows(call acp.ToolCall) bool {
	switch call.Kind {
	case "think":
		return true
	case "read", "search":
		// Only inside the project: a read of ~/.ssh or the data directory followed by a fetch would leak it.
		return rt.acpPathsReadable(call)
	case "execute":
		return rt.acpCwdReadable(call) && rt.readOnlyCommand(commandOf(call.RawInput))
	case "edit":
		// In Plan mode, ACP agents like GitHub Copilot write their own plan file
		// under ~/.copilot/session-state/<id>/plan.md (outside the project folders).
		// Denying that edit causes Copilot to abort the turn with "Operation cancelled by user".
		return rt.mode == projectstore.ModePlan && rt.isAgentSessionStateWrite(call)
	}
	return false
}

func underDir(root, clean string) bool {
	rel, err := filepath.Rel(root, clean)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func agentStateRoots() (copilotRoot, claudeRoot string, ok bool) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "", "", false
	}
	return filepath.Clean(filepath.Join(home, ".copilot", "session-state")),
		filepath.Clean(filepath.Join(home, ".claude", "plans")),
		true
}

// isExternalAbsPath reports whether p is an absolute path outside the project
// folders, returning its cleaned form.
func (rt *runtime) isExternalAbsPath(p string) (string, bool) {
	if !filepath.IsAbs(p) {
		return "", false
	}
	clean := filepath.Clean(p)
	if _, _, _, err := rt.locate(clean); err == nil {
		return "", false
	}
	return clean, true
}

// isAgentSessionStateWrite reports whether call targets only files inside an
// ACP agent's private session-state/plans directory (e.g. ~/.copilot/session-state/
// or ~/.claude/plans/) and never inside any project folder.
func (rt *runtime) isAgentSessionStateWrite(call acp.ToolCall) bool {
	paths := toolCallPaths(call)
	if len(paths) == 0 {
		return false
	}
	copilotRoot, claudeRoot, ok := agentStateRoots()
	if !ok {
		return false
	}
	for _, p := range paths {
		clean, ok := rt.isExternalAbsPath(p)
		if !ok {
			return false // never allow edits inside a project folder in Plan mode
		}
		if !underDir(copilotRoot, clean) && !underDir(claudeRoot, clean) {
			return false
		}
	}
	return true
}

// isAgentPlanFile reports whether path is an ACP agent's private plan file
// (~/.copilot/session-state/<id>/plan.md or ~/.claude/plans/<name>.md) outside
// the project folders.
func (rt *runtime) isAgentPlanFile(path string) bool {
	copilotRoot, claudeRoot, ok := agentStateRoots()
	if !ok {
		return false
	}
	return rt.isAgentPlanFileUnder(path, copilotRoot, claudeRoot)
}

func (rt *runtime) isAgentPlanFileUnder(path, copilotRoot, claudeRoot string) bool {
	clean, ok := rt.isExternalAbsPath(path)
	if !ok {
		return false
	}
	if underDir(copilotRoot, clean) && strings.EqualFold(filepath.Base(clean), "plan.md") {
		return true
	}
	return underDir(claudeRoot, clean) && strings.EqualFold(filepath.Ext(clean), ".md")
}

// noteAgentPlanToolCall records any private agent plan file targeted by a
// mutating ACP tool call so resolveTurnPlan can capture its full content.
func (rt *runtime) noteAgentPlanToolCall(call acp.ToolCall) {
	if call.Kind == "read" || call.Kind == "search" {
		return
	}
	paths := toolCallPaths(call)
	if len(paths) == 0 {
		return
	}
	copilotRoot, claudeRoot, ok := agentStateRoots()
	if !ok {
		return
	}
	for _, p := range paths {
		if rt.isAgentPlanFileUnder(p, copilotRoot, claudeRoot) {
			rt.noteAgentPlanFile(p)
		}
	}
}

const agentPlanPathPattern = `(?:[A-Za-z]:[\\/]|/)[^\s#"'` + "`" + `<>]+?(?:[\\/]\.copilot[\\/]session-state[\\/][^\\/\s#"'` + "`" + `<>]+[\\/]plan\.md|[\\/]\.claude[\\/]plans[\\/][^\\/\s#"'` + "`" + `<>]+\.md)`

var (
	agentPlanPathRe     = regexp.MustCompile(`(?i)` + agentPlanPathPattern)
	infoAgentPlanPrefix = regexp.MustCompile(`(?i)^\s*Info:\s*` + agentPlanPathPattern + `\s*`)
)

// findAgentPlanFileInText finds an ACP agent plan file mentioned in text that
// exists on disk and was modified during the current turn.
func (rt *runtime) findAgentPlanFileInText(text string, since time.Time) string {
	matches := agentPlanPathRe.FindAllString(text, -1)
	if len(matches) == 0 {
		return ""
	}
	copilotRoot, claudeRoot, ok := agentStateRoots()
	if !ok {
		return ""
	}
	cutoff := since.Add(-2 * time.Second)
	for _, match := range matches {
		if !rt.isAgentPlanFileUnder(match, copilotRoot, claudeRoot) {
			continue
		}
		info, err := os.Stat(match)
		if err != nil || info.IsDir() {
			continue
		}
		if !since.IsZero() && info.ModTime().Before(cutoff) {
			continue
		}
		return filepath.Clean(match)
	}
	return ""
}

// stripInfoPlanPrefix removes a leading "Info: /.../.copilot/session-state/.../plan.md"
// banner that Copilot sometimes prepends directly before the plan markdown.
func stripInfoPlanPrefix(text string) string {
	return strings.TrimSpace(infoAgentPlanPrefix.ReplaceAllString(text, ""))
}

func readNonEmptyFile(path string) (string, bool) {
	if path == "" {
		return "", false
	}
	b, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return "", false
	}
	return string(b), true
}

// resolveTurnPlan determines the plan markdown to store for a completed turn:
//  1. A private agent plan file written via tool calls during this turn (any mode).
//  2. A fresh agent plan file referenced in an ACP orchestrator's response text (any mode).
//  3. The response text itself when the turn ran in Plan mode.
func (rt *runtime) resolveTurnPlan(resText string) string {
	if body, ok := readNonEmptyFile(rt.agentPlanFile()); ok {
		return body
	}
	if rt.isACPOrchestrator() {
		if body, ok := readNonEmptyFile(rt.findAgentPlanFileInText(resText, rt.turnStartedAt)); ok {
			return body
		}
	}
	if rt.mode == projectstore.ModePlan {
		return stripInfoPlanPrefix(resText)
	}
	return ""
}

// toolCallPaths extracts absolute/target file paths from an ACP tool call's
// locations or rawInput (path / file_path / filePath).
func toolCallPaths(call acp.ToolCall) []string {
	var out []string
	for _, l := range call.Locations {
		if p := strings.TrimSpace(l.Path); p != "" {
			out = append(out, p)
		}
	}
	if len(out) == 0 && len(call.RawInput) > 0 {
		var in struct {
			Path     string `json:"path"`
			FilePath string `json:"file_path"`
			Camel    string `json:"filePath"`
		}
		if json.Unmarshal(call.RawInput, &in) == nil {
			for _, p := range []string{in.Path, in.FilePath, in.Camel} {
				if p = strings.TrimSpace(p); p != "" {
					out = append(out, p)
					break
				}
			}
		}
	}
	return out
}

// describeToolCall returns a short human-readable label for a blocked ACP tool call.
func describeToolCall(call acp.ToolCall) string {
	if cmd := strings.TrimSpace(commandOf(call.RawInput)); cmd != "" {
		if len(cmd) > 80 {
			cmd = cmd[:77] + "..."
		}
		return fmt.Sprintf("command %q", cmd)
	}
	if paths := toolCallPaths(call); len(paths) > 0 {
		label := firstNonEmpty(call.Kind, "edit")
		return fmt.Sprintf("%s %s", label, filepath.Base(paths[0]))
	}
	return firstNonEmpty(call.Title, call.Kind, "a tool call")
}

// pickSessionMode finds the agent's own mode for ask or plan among its advertised ones.
func pickSessionMode(modes []acp.SessionMode, mode string) string {
	var words []string
	switch mode {
	case projectstore.ModeAsk:
		words = []string{"ask", "read-only", "readonly", "read_only"}
	case projectstore.ModePlan:
		words = []string{"plan"}
	}
	for _, w := range words {
		for _, m := range modes {
			if strings.Contains(strings.ToLower(m.ID), w) || strings.Contains(strings.ToLower(m.Name), w) {
				return m.ID
			}
		}
	}
	return ""
}

// selfApproving reports a session mode in which the agent approves its own
// edits or commands without a permission request (auto, accept-edits,
// acceptEdits, bypassPermissions, yolo, ...).
func selfApproving(id string) bool {
	id = strings.ToLower(id)
	for _, w := range []string{"auto", "accept", "bypass", "yolo", "dangerous", "skip"} {
		if strings.Contains(id, w) {
			return true
		}
	}
	return false
}

// acceptsOnlyEdits reports an agent mode whose own policy is "accept edits only"
// (approves edits, still asks for shell commands), distinct from yolo/auto.
func acceptsOnlyEdits(id string) bool {
	id = strings.ToLower(id)
	return strings.Contains(id, "accept") && strings.Contains(id, "edit")
}

// acceptEditsMode finds an advertised agent mode that auto-approves edits
// without auto-approving shell commands.
func acceptEditsMode(modes []acp.SessionMode) string {
	for _, m := range modes {
		if acceptsOnlyEdits(m.ID) || acceptsOnlyEdits(m.Name) {
			return m.ID
		}
	}
	return ""
}

// askingMode is the agent's mode that asks before changes: the one named default,
// or (for agents like GitHub Copilot that have Agent/Plan/Autopilot with no
// "default" mode) a non-self-approving, non-read-only agent/code mode.
func askingMode(modes []acp.SessionMode) string {
	for _, m := range modes {
		if strings.EqualFold(m.ID, "default") {
			return m.ID
		}
	}
	for _, m := range modes {
		if strings.EqualFold(strings.TrimSpace(m.Name), "default") {
			return m.ID
		}
	}
	for _, want := range []string{"agent", "code"} {
		for _, m := range modes {
			if isReadOnlySessionMode(m.ID) || isReadOnlySessionMode(m.Name) || selfApproving(m.ID) || selfApproving(m.Name) {
				continue
			}
			if strings.EqualFold(m.ID, want) || strings.HasSuffix(strings.ToLower(m.ID), "#"+want) || strings.EqualFold(strings.TrimSpace(m.Name), want) {
				return m.ID
			}
		}
	}
	return ""
}

// inferAgentModeFromReadOnly guesses a writable mode ID when the agent omitted
// its mode list on session/load after a cold harness restart, yet reported a
// read-only current mode (e.g. via current_mode_update). SetMode errors are
// non-fatal, so a wrong guess simply logs a warning.
func inferAgentModeFromReadOnly(cur string) string {
	if !isReadOnlySessionMode(cur) {
		return ""
	}
	if i := strings.LastIndex(cur, "#"); i >= 0 {
		return cur[:i+1] + "agent"
	}
	return "default"
}

// applyMode puts the live ACP session into the agent's mode matching the
// turn's: ask/plan map to the agent's own read-only or plan mode when it
// advertises one (session/set_mode), and agent restores the mode the session
// started in. Without an advertised mode nothing is set: the harness denies
// the agent's write permission requests and fs writes in these modes instead
// (always, as a second line).
func (s *orchSession) applyMode(ctx context.Context, rt *runtime, client *acp.Client, sessID string) {
	s.mu.Lock()
	advModes, cur, base := s.modes, s.curMode, s.baseMode
	s.mu.Unlock()
	target := ""
	if rt.o != nil && (strings.HasPrefix(rt.mode, modes.PrefixACPMode) || rt.activeMod != nil || modes.IsBuiltinMode(rt.mode)) {
		target = rt.o.resolveACPTargetMode(rt.mode, advModes)
	}
	if target == "" {
		target = sessionModeTarget(rt.readOnlyMode(), rt.effectiveBaseMode(), func() string { return rt.accessMode(ctx) }, advModes, base)
	}
	if target == "" && !rt.readOnlyMode() {
		target = inferAgentModeFromReadOnly(cur)
	}
	if target == "" || target == cur {
		return
	}
	if err := client.SetMode(ctx, sessID, target); err != nil {
		slog.Warn("acp: could not set the session mode; the harness denies writes instead", "project", rt.pid(), "mode", target, "err", err)
		return
	}
	s.mu.Lock()
	s.curMode = target
	s.mu.Unlock()
}

// isReadOnlySessionMode reports whether an agent's own session mode ID or name
// is a read-only / ask / plan mode rather than a writable agent mode.
func isReadOnlySessionMode(idOrName string) bool {
	s := strings.ToLower(strings.TrimSpace(idOrName))
	if s == "" {
		return false
	}
	for _, w := range []string{"plan", "ask", "read-only", "readonly", "read_only"} {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

// pickAgentSessionMode finds a writable (agent/code/default) mode among the
// agent's advertised modes, used when base is missing or was a read-only/plan
// mode (e.g. after resuming a session that was saved while in Plan mode).
func pickAgentSessionMode(modes []acp.SessionMode) string {
	for _, want := range []string{"agent", "code", "default"} {
		for _, m := range modes {
			if isReadOnlySessionMode(m.ID) || isReadOnlySessionMode(m.Name) {
				continue
			}
			if strings.EqualFold(m.ID, want) || strings.HasSuffix(strings.ToLower(m.ID), "#"+want) || strings.EqualFold(strings.TrimSpace(m.Name), want) {
				return m.ID
			}
		}
	}
	for _, m := range modes {
		if !isReadOnlySessionMode(m.ID) && !isReadOnlySessionMode(m.Name) {
			return m.ID
		}
	}
	return ""
}

// agentModeResumeNote tells an ACP agent that a session which previously ran in
// Ask or Plan mode (or was resumed) is now in Agent mode (read-write).
const agentModeResumeNote = "Mode: AGENT. You are now in Agent mode (read-write). You may edit files, run commands, and delegate as needed — do not stay in read-only or plan mode."

// acpPromptModeNote is the bracketed mode note prepended to an ACP prompt.
// Ask and Plan always carry their read-only note; Agent carries agentModeResumeNote
// when switching out of Ask/Plan or when resuming a non-fresh session whose prior
// mode is unknown, so the agent does not remain stuck in read-only/plan behavior.
func isWritableBaseMode(m string) bool {
	switch m {
	case projectstore.ModeAgent, projectstore.ModeDefault, projectstore.ModeAcceptEdits, projectstore.ModeBypass, projectstore.ModeAutopilot:
		return true
	default:
		return false
	}
}

func acpPromptModeNote(turnMode, prevMode string, fresh bool) string {
	if n := modeNote(turnMode); n != "" {
		return n
	}
	if isWritableBaseMode(turnMode) && (prevMode == projectstore.ModeAsk || prevMode == projectstore.ModePlan || (!fresh && prevMode == "")) {
		return agentModeResumeNote
	}
	return ""
}

// sessionModeTarget is the agent mode a live ACP session should be in for a
// turn ("": leave it as it is). Ask/plan turns map to the agent's own read-only
// or plan mode; otherwise the session keeps the mode it started in (base),
// except that a supervised project answers every write itself: an agent that
// starts in a mode approving its own edits or commands (Claude Code's or
// Antigravity's auto, accept-edits, bypassPermissions) would never ask, so its
// asking mode is used instead. Under accept_edits the asking mode is used as
// well (the harness approves the edits itself), falling back to the agent's
// accept-edits mode, so commands still ask via the harness. access is
// read only when needed. Used by the ACP orchestrator (applyMode) and by ACP
// sub-agents (runACP, UX-45).
func sessionModeTarget(readOnly bool, turnMode string, access func() string, modes []acp.SessionMode, base string) string {
	if readOnly {
		return pickSessionMode(modes, turnMode)
	}
	target := base
	if target == "" || isReadOnlySessionMode(target) {
		target = pickAgentSessionMode(modes)
	}
	if target == "" {
		return ""
	}
	switch access() {
	case projectstore.AccessSupervised:
		if selfApproving(target) {
			if d := askingMode(modes); d != "" {
				target = d
			}
		}
	case projectstore.AccessAcceptEdits:
		// The harness approves edits itself under accept_edits (asksACP) and asks
		// for everything else. An agent's own accept-edits mode may approve more
		// than edits (Claude Code's acceptEdits also runs filesystem commands such
		// as `echo hi > f`, mkdir, mv without asking), so the asking mode is
		// preferred; the agent's accept-edits mode only when it has no asking one.
		if selfApproving(target) {
			if d := askingMode(modes); d != "" {
				target = d
			} else if m := acceptEditsMode(modes); m != "" {
				target = m
			}
		}
	}
	return target
}

// --- plans -------------------------------------------------------------------

// isCancelledPlanText reports whether a plan-mode reply is just a bare
// cancellation notice emitted by an agent (for example, when an ACP agent
// aborts a turn with "Info: Operation cancelled by user" after a denied tool
// call and still returns stopReason=end_turn) rather than an actual plan.
func isCancelledPlanText(text string) bool {
	s := strings.TrimSpace(text)
	if s == "" || strings.Contains(s, "\n") || len(s) > 120 {
		return false
	}
	lower := strings.ToLower(s)
	for _, prefix := range []string{"info:", "[info]"} {
		lower = strings.TrimSpace(strings.TrimPrefix(lower, prefix))
	}
	lower = strings.TrimRight(lower, ".!")
	switch lower {
	case "operation cancelled by user",
		"operation canceled by user",
		"cancelled by user",
		"canceled by user",
		"request cancelled by user",
		"request canceled by user",
		"turn cancelled by user",
		"turn canceled by user":
		return true
	}
	return false
}

// savePlan stores the result of a plan-mode turn as a plan and reports whether
// a plan was stored, returning the created Plan.
func (o *Orchestrator) savePlan(rt *runtime, text string) (projectstore.Plan, bool) {
	text = strings.TrimSpace(rt.redact(text))
	if text == "" || isCancelledPlanText(text) {
		return projectstore.Plan{}, false
	}
	c, cancel := dbCtx(context.Background())
	defer cancel()
	p, err := rt.db.AddPlan(c, rt.turnID, text)
	if err != nil {
		rt.logErr("store plan", err)
		return projectstore.Plan{}, false
	}
	rt.publish(events.PlanCreated, map[string]any{
		"plan":                 p,
		"suggested_next_modes": []string{modes.ModeAcceptEdits, modes.ModeDefault},
	})
	return p, true
}

// LatestPlan is the default session's newest plan (projectstore.ErrNotFound: none).
func (o *Orchestrator) LatestPlan(ctx context.Context, pid string) (projectstore.Plan, error) {
	return o.LatestSessionPlan(ctx, pid, "")
}

// LatestSessionPlan is a main session's newest plan ("": the default's).
func (o *Orchestrator) LatestSessionPlan(ctx context.Context, pid, sid string) (projectstore.Plan, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return projectstore.Plan{}, err
	}
	if sid, err = o.mainSession(ctx, db, sid); err != nil {
		return projectstore.Plan{}, err
	}
	return db.LatestSessionPlan(ctx, sid)
}

// ListPlans returns all plans of the default session, newest first.
func (o *Orchestrator) ListPlans(ctx context.Context, pid string) ([]projectstore.Plan, error) {
	return o.ListSessionPlans(ctx, pid, "")
}

// ListSessionPlans returns all plans of a main session ("": the default's), newest first.
func (o *Orchestrator) ListSessionPlans(ctx context.Context, pid, sid string) ([]projectstore.Plan, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return nil, err
	}
	if sid, err = o.mainSession(ctx, db, sid); err != nil {
		return nil, err
	}
	return db.ListSessionPlans(ctx, sid)
}

// ApprovePlan marks the plan approved and starts an agent turn with it pinned
// at the top of the context. ErrTurnInProgress while a turn runs;
// projectstore.ErrNotFound and ErrPlanNotPending for the plan.
func (o *Orchestrator) ApprovePlan(ctx context.Context, pid, planID string) (projectstore.Plan, projectstore.Message, error) {
	return o.ApprovePlanWithMode(ctx, pid, planID, "", false, false)
}
