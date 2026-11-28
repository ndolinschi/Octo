package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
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
	if n := modeNote(rt.mode); n != "" {
		return "\n" + n + "\n"
	}
	return ""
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
	return rt.mode == projectstore.ModeAsk || rt.mode == projectstore.ModePlan
}

// modeRefusal is the tool error of a refused call.
func (rt *runtime) modeRefusal(what string) string {
	return fmt.Sprintf("Refused: %s is not allowed in %s mode, which is read-only. Say what you would do and ask the user to switch to Agent mode.",
		what, rt.mode)
}

// guardMode makes the registry read-only for ask and plan turns, in the tool
// gate itself (the prompt asks for the same, but does not enforce it): write
// tools, delegation and shell commands that are not on the read-only list are
// refused with a message. It runs after the other guards, so a refused call
// raises no approval.
func (rt *runtime) guardMode(reg *tools.Registry) {
	if !rt.readOnlyMode() {
		return
	}
	refuse := func(what string) func(tools.Handler) tools.Handler {
		return func(tools.Handler) tools.Handler {
			return func(context.Context, json.RawMessage) (string, bool, error) {
				return rt.modeRefusal(what), true, nil
			}
		}
	}
	reg.Decorate(local.ToolWriteFile, refuse("writing files"))
	reg.Decorate(local.ToolEdit, refuse("editing files"))
	reg.Decorate(ToolSpawnAgent, refuse("delegating to a sub-agent"))
	for _, name := range []string{ToolWriteNote, ToolSaveNote, ToolDeleteNote} {
		reg.Decorate(name, refuse("writing notes"))
	}
	reg.Decorate(local.ToolBash, func(next tools.Handler) tools.Handler {
		return func(ctx context.Context, input json.RawMessage) (string, bool, error) {
			var in struct{ Command string }
			_ = json.Unmarshal(input, &in)
			if !ReadOnlyCommand(in.Command) {
				return rt.modeRefusal("this shell command (only simple read-only commands such as ls, cat, grep, git status or git diff run)"), true, nil
			}
			return next(ctx, input)
		}
	})
}

// readOnlyPrograms may run in a read-only mode, as a single simple command.
var readOnlyPrograms = map[string]bool{
	"ls": true, "cat": true, "head": true, "tail": true, "wc": true, "pwd": true, "echo": true, "grep": true, "rg": true,
	"find": true, "which": true, "file": true, "stat": true, "tree": true, "sort": true, "uniq": true, "diff": true,
	"basename": true, "dirname": true, "date": true, "du": true, "df": true, "cut": true, "tr": true, "nl": true,
}

var readOnlyGit = map[string]bool{
	"status": true, "log": true, "diff": true, "show": true, "ls-files": true, "rev-parse": true, "blame": true,
	"shortlog": true, "describe": true, "ls-tree": true, "cat-file": true,
}

// ReadOnlyCommand reports whether command is on the small allow-list of shell
// commands that cannot change anything: one simple command, or a pipeline of
// simple commands separated by unquoted single `|` (each stage checked by
// approval.Tokens: no redirection, substitution, expansion, or other operator),
// of known read-only programs without options that write or run something
// (find -exec, -delete; git --output; rg --pre; sort -o).
func ReadOnlyCommand(command string) bool {
	stages, ok := splitReadOnlyPipeline(command)
	if !ok {
		return false
	}
	for _, stage := range stages {
		if !readOnlySimpleCommand(stage) {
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

func readOnlySimpleCommand(command string) bool {
	words, ok := approval.Tokens(command)
	if !ok {
		return false
	}
	prog := path.Base(words[0])
	args := words[1:]
	bad := func(opts ...string) bool {
		for _, a := range args {
			for _, o := range opts {
				if a == o || (strings.HasPrefix(o, "--") && strings.HasPrefix(a, o+"=")) {
					return true
				}
			}
		}
		return false
	}
	switch {
	case prog == "git":
		if len(args) == 0 || !readOnlyGit[args[0]] {
			return false
		}
		for _, a := range args {
			if strings.HasPrefix(a, "--output") || strings.HasPrefix(a, "--ext-diff") || a == "-c" || strings.HasPrefix(a, "--exec-path") {
				return false
			}
		}
		return true
	case prog == "find":
		return !bad("-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls")
	case prog == "rg":
		return !bad("--pre", "--hostname-bin")
	case prog == "sort":
		return !bad("-o", "--output")
	case prog == "diff", prog == "tree":
		return !bad("-o", "--output")
	}
	return readOnlyPrograms[prog]
}

// --- ACP orchestrators ------------------------------------------------------

// acpModeAllows reports whether a read-only mode lets an ACP permission request through.
func (rt *runtime) acpModeAllows(call acp.ToolCall) bool {
	switch call.Kind {
	case "read", "search", "think", "fetch":
		return true
	case "execute":
		return ReadOnlyCommand(commandOf(call.RawInput))
	case "edit":
		// In Plan mode, ACP agents like GitHub Copilot write their own plan file
		// under ~/.copilot/session-state/<id>/plan.md (outside the project folders).
		// Denying that edit causes Copilot to abort the turn with "Operation cancelled by user".
		return rt.mode == projectstore.ModePlan && rt.isAgentSessionStateWrite(call)
	}
	return false
}

// isAgentSessionStateWrite reports whether call targets only files inside an
// ACP agent's private session-state directory (e.g. ~/.copilot/session-state/)
// and never inside any project folder.
func (rt *runtime) isAgentSessionStateWrite(call acp.ToolCall) bool {
	paths := toolCallPaths(call)
	if len(paths) == 0 {
		return false
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return false
	}
	allowedRoot := filepath.Clean(filepath.Join(home, ".copilot", "session-state"))
	for _, p := range paths {
		if !filepath.IsAbs(p) {
			return false
		}
		clean := filepath.Clean(p)
		if _, _, _, err := rt.locate(clean); err == nil {
			return false // never allow edits inside a project folder in Plan mode
		}
		rel, err := filepath.Rel(allowedRoot, clean)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return false
		}
	}
	return true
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
	modes, cur, base := s.modes, s.curMode, s.baseMode
	s.mu.Unlock()
	target := sessionModeTarget(rt.readOnlyMode(), rt.mode, func() string { return rt.accessMode(ctx) }, modes, base)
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
func acpPromptModeNote(turnMode, prevMode string, fresh bool) string {
	if n := modeNote(turnMode); n != "" {
		return n
	}
	if turnMode == projectstore.ModeAgent && (prevMode == projectstore.ModeAsk || prevMode == projectstore.ModePlan || (!fresh && prevMode == "")) {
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
// a plan was stored.
func (o *Orchestrator) savePlan(rt *runtime, text string) bool {
	text = strings.TrimSpace(rt.redact(text))
	if text == "" || isCancelledPlanText(text) {
		return false
	}
	c, cancel := dbCtx(context.Background())
	defer cancel()
	p, err := rt.db.AddPlan(c, rt.turnID, text)
	if err != nil {
		rt.logErr("store plan", err)
		return false
	}
	rt.publish(events.PlanCreated, map[string]any{"plan": p})
	return true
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

// ApprovePlan marks the plan approved and starts an agent turn with it pinned
// at the top of the context. ErrTurnInProgress while a turn runs;
// projectstore.ErrNotFound and ErrPlanNotPending for the plan.
func (o *Orchestrator) ApprovePlan(ctx context.Context, pid, planID string) (projectstore.Plan, projectstore.Message, error) {
	db, err := o.store.Get(ctx, pid)
	if err != nil {
		return projectstore.Plan{}, projectstore.Message{}, err
	}
	p, err := db.Plan(ctx, planID)
	if err != nil {
		return p, projectstore.Message{}, err
	}
	if p.Status != projectstore.PlanPending {
		return p, projectstore.Message{}, ErrPlanNotPending
	}
	if p.SessionID != "" && o.RunningSession(pid, p.SessionID) || p.SessionID == "" && o.Running(pid) {
		return p, projectstore.Message{}, ErrTurnInProgress
	}
	// The approved plan runs in the session that made it.
	msg, err := o.StartWith(ctx, pid, approvePrompt, StartOpts{SessionID: p.SessionID, Mode: projectstore.ModeAgent, PlanText: p.Text})
	if err != nil {
		return p, msg, err
	}
	if p, err = db.ApprovePlan(ctx, planID); err != nil && !errors.Is(err, projectstore.ErrPlanNotPending) {
		return p, msg, err
	}
	o.hub.Publish(pid, events.PlanApproved, map[string]any{"plan": p})
	return p, msg, nil
}
