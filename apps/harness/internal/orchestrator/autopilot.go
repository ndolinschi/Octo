package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/activity"
	"github.com/ndolinschi/Octo/apps/harness/internal/agent"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/router"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

const (
	// AutopilotCommand marks user messages authored by the Autopilot judge so
	// the UI can badge them distinctly from messages typed by the human.
	AutopilotCommand = "autopilot"
	// DefaultAutopilotMaxSteps bounds consecutive Autopilot follow-up turns
	// started without human intervention (resets on every human message).
	DefaultAutopilotMaxSteps = 10
	// maxAutopilotInputsPerTurn caps how many request_input forms the judge may
	// auto-answer within a single turn before escalating to the human.
	maxAutopilotInputsPerTurn = 5
	// AutopilotJudgeTimeout bounds a single tool-less judge LLM call.
	AutopilotJudgeTimeout = 60 * time.Second
	// autopilotContextCap limits the serialized conversation context handed to the judge.
	autopilotContextCap = 24_000
	// autopilotEntryCap limits an individual older transcript line in judge context.
	autopilotEntryCap = 2_400
	// autopilotMaxEntries bounds how many recent transcript entries are packed.
	autopilotMaxEntries = 40
)

const autopilotTurnSystemPrompt = `You are the Autopilot Judge overseeing a coding agent working on a software project for the user.
You have NO tools and cannot edit files or run commands. Your job is to review the user's original requirements, the conversation history, and the agent's latest reply/work done, then decide what should happen next.

Respond with ONLY a single JSON object (no surrounding prose):
{
  "action": "continue" | "done" | "escalate",
  "message": "Concise, direct reply to send back to the coding agent (required when action is \"continue\", empty otherwise)",
  "reason": "Short one-sentence explanation of your decision"
}

Decision rules:
- Choose "done" when the user's requirements have been satisfied and verified (or the user only asked a question that was fully answered). Do NOT invent new unrequested work.
- Choose "continue" when:
  1. The agent asked a clarifying question, proposed a design/plan waiting for confirmation, or presented options that can be reasonably decided from the user's requirements and good engineering defaults.
  2. Work is clearly incomplete (for example, remaining tasks from the user's request or plan, or missing build/test verification that the user asked for).
  Write "message" as the user's concise next reply to the agent: answer its question directly, approve a sensible plan/option, or direct the exact next step. Keep it focused and actionable.
- Choose "escalate" when the human MUST weigh in:
  1. Missing credentials, API keys, secrets, external account logins, or manual external actions.
  2. Destructive or irreversible actions (force-push, deleting user data, production deploys, billing changes).
  3. Genuine product/business ambiguity that cannot be responsibly inferred from the user's requirements.
  4. The agent is stuck in a loop or repeatedly failing on the same error with no clear path forward.`

const autopilotInputSystemPrompt = `You are the Autopilot Judge answering a structured input form (request_input) on behalf of the user while a coding agent works on the user's requirements.
You have NO tools. Review the user's requirements, conversation context, and the form's JSON Schema carefully.

Respond with ONLY a single JSON object (no surrounding prose):
{
  "action": "submit" | "escalate",
  "values": { "<field_id>": <typed_value> },
  "reason": "Short one-sentence explanation"
}

Rules:
- Choose "submit" when you can responsibly answer every required visible field from the user's requirements, conversation context, and sensible engineering defaults.
- Every value in "values" MUST match the field's JSON Schema type exactly (string, boolean, number/integer, or array of strings for multi-select; enum/oneOf values must match one of the exact allowed values).
- Omit fields hidden by x-octo.visible_when conditions.
- Choose "escalate" if the form asks for private personal information, credentials, external URLs/accounts you cannot know, destructive confirmation, or a genuinely ambiguous product choice not inferable from context.`

type autopilotDecision struct {
	Action  string `json:"action"`
	Message string `json:"message"`
	Reason  string `json:"reason"`
}

type autopilotInputDecision struct {
	Action string         `json:"action"`
	Values map[string]any `json:"values"`
	Reason string         `json:"reason"`
}

func (o *Orchestrator) autopilotMaxSteps() int {
	if o.opts.AutopilotMaxSteps > 0 {
		return o.opts.AutopilotMaxSteps
	}
	return DefaultAutopilotMaxSteps
}

func (o *Orchestrator) autopilotStepCount(key string) int {
	o.autopilotMu.Lock()
	defer o.autopilotMu.Unlock()
	return o.autopilotSteps[key]
}

func (o *Orchestrator) bumpAutopilotSteps(key string) int {
	o.autopilotMu.Lock()
	defer o.autopilotMu.Unlock()
	o.autopilotSteps[key]++
	return o.autopilotSteps[key]
}

func (o *Orchestrator) decAutopilotSteps(key string) {
	o.autopilotMu.Lock()
	if o.autopilotSteps[key] > 1 {
		o.autopilotSteps[key]--
	} else {
		delete(o.autopilotSteps, key)
	}
	o.autopilotMu.Unlock()
}

func (o *Orchestrator) resetAutopilotSteps(key string) {
	o.autopilotMu.Lock()
	delete(o.autopilotSteps, key)
	o.autopilotMu.Unlock()
}

func (o *Orchestrator) markAutopilotCancelled(key string) {
	o.autopilotMu.Lock()
	delete(o.autopilotSteps, key)
	o.autopilotEpoch[key]++
	o.autopilotMu.Unlock()
}

func (o *Orchestrator) markProjectAutopilotCancelled(pid string) {
	o.autopilotMu.Lock()
	for k := range o.autopilotSteps {
		if ofProject(k, pid) {
			delete(o.autopilotSteps, k)
		}
	}
	for k := range o.autopilotEpoch {
		if ofProject(k, pid) {
			o.autopilotEpoch[k]++
		}
	}
	o.autopilotProjEpoch[pid]++
	o.autopilotMu.Unlock()
}

func (o *Orchestrator) autopilotCancelToken(pid, key string) (uint64, uint64) {
	o.autopilotMu.Lock()
	defer o.autopilotMu.Unlock()
	return o.autopilotEpoch[key], o.autopilotProjEpoch[pid]
}

func (o *Orchestrator) forgetAutopilotSession(key string) {
	o.autopilotMu.Lock()
	delete(o.autopilotSteps, key)
	delete(o.autopilotEpoch, key)
	o.autopilotMu.Unlock()
}

// hasPasswordField reports whether any property in schema requests a secret.
// Forms containing secrets are never answered by the Autopilot judge.
func hasPasswordField(schema inputs.Schema) bool {
	for _, p := range schema.Properties {
		if p.IsPassword() {
			return true
		}
	}
	return false
}

// extractJSONObject locates the outermost JSON object in raw text (stripping
// optional markdown code fences).
func extractJSONObject(raw string) string {
	s := strings.TrimSpace(unfence(strings.TrimSpace(raw)))
	start := strings.IndexByte(s, '{')
	end := strings.LastIndexByte(s, '}')
	if start < 0 || end <= start {
		return ""
	}
	return s[start : end+1]
}

func parseAutopilotDecision(raw string) (autopilotDecision, error) {
	body := extractJSONObject(raw)
	if body == "" {
		return autopilotDecision{}, errors.New("judge response contained no JSON object")
	}
	var d autopilotDecision
	if err := json.Unmarshal([]byte(body), &d); err != nil {
		return autopilotDecision{}, fmt.Errorf("parse judge JSON: %w", err)
	}
	d.Action = strings.ToLower(strings.TrimSpace(d.Action))
	d.Message = strings.TrimSpace(d.Message)
	d.Reason = strings.TrimSpace(d.Reason)
	switch d.Action {
	case "continue":
		if d.Message == "" {
			return autopilotDecision{}, errors.New("judge chose continue with an empty message")
		}
		return d, nil
	case "done", "escalate":
		return d, nil
	default:
		return autopilotDecision{}, fmt.Errorf("unknown judge action %q", d.Action)
	}
}

func parseAutopilotInputDecision(raw string) (autopilotInputDecision, error) {
	body := extractJSONObject(raw)
	if body == "" {
		return autopilotInputDecision{}, errors.New("judge input response contained no JSON object")
	}
	var d autopilotInputDecision
	if err := json.Unmarshal([]byte(body), &d); err != nil {
		return autopilotInputDecision{}, fmt.Errorf("parse judge input JSON: %w", err)
	}
	d.Action = strings.ToLower(strings.TrimSpace(d.Action))
	d.Reason = strings.TrimSpace(d.Reason)
	switch d.Action {
	case "submit":
		if d.Values == nil {
			d.Values = map[string]any{}
		}
		return d, nil
	case "escalate":
		return d, nil
	default:
		return autopilotInputDecision{}, fmt.Errorf("unknown judge input action %q", d.Action)
	}
}

// judgeRoute selects the backend for the tool-less Autopilot judge:
//  1. Explicit models.judge: ACP ref -> that ACP agent; API model -> built-in
//     loop when available, else fallback to the active ACP orchestrator.
//  2. Automatic (empty / "auto"): built-in API/router model (project's
//     orchestrator -> balanced -> fast -> default balanced) when available,
//     else fallback to a tool-less ephemeral ACP session on the active ACP agent.
func (rt *runtime) judgeRoute() (apiModel string, acpTargetVal acpTarget, isACP bool, err error) {
	explicit := rt.models.JudgeModel()
	if explicit != "" {
		if id, m, ok := plugins.ParseACPRef(explicit); ok {
			t, msg := rt.pickACPAgent(id, m)
			if msg != "" {
				return "", acpTarget{}, true, noProvider(msg)
			}
			return "", t, true, nil
		}
		if rt.o.modelOff(explicit) == "" {
			return explicit, acpTarget{}, false, nil
		}
		if rt.isACPOrchestrator() {
			t, terr := rt.acpOrchestratorTarget()
			if terr == nil {
				return "", t, true, nil
			}
		}
		return "", acpTarget{}, false, noProvider("")
	}
	for _, cand := range []string{rt.models.Orchestrator, rt.models.Balanced, rt.models.Fast, config.DefaultModels().Balanced} {
		if cand != "" && !plugins.IsACPRef(cand) && rt.o.modelOff(cand) == "" {
			return cand, acpTarget{}, false, nil
		}
	}
	if rt.isACPOrchestrator() {
		t, terr := rt.acpOrchestratorTarget()
		if terr != nil {
			return "", acpTarget{}, true, terr
		}
		return "", t, true, nil
	}
	return "", acpTarget{}, false, noProvider("")
}

func (rt *runtime) judgeHints() router.Hints {
	return router.Hints{
		BudgetKey: rt.pid(), Role: "judge", Depth: 1, TierHint: string(projectstore.TierBalanced),
		TierPolicy: rt.models.Policy(), Task: "Autopilot judge", BudgetUSD: rt.info.BudgetUSD,
	}
}

// runJudgeLLM executes one single-shot, tool-less LLM call (built-in Messages
// API or ephemeral tool-less ACP session) and returns its redacted reply text.
func (rt *runtime) runJudgeLLM(ctx context.Context, orchID, system, userPrompt string) (string, error) {
	apiModel, target, isACP, err := rt.judgeRoute()
	if err != nil {
		return "", err
	}
	jctx, cancel := context.WithTimeout(ctx, AutopilotJudgeTimeout)
	defer cancel()
	if isACP {
		return rt.runJudgeACP(jctx, target, system, userPrompt)
	}
	client, wireModel, useRouter := rt.o.clientForModel(apiModel)
	rtr := rt.o.opts.Router
	if !useRouter {
		rtr = nil
	}
	loop := agent.Loop{
		Client: client, Registry: tools.NewRegistry(), Model: apiModel, RequestModel: wireModel, System: system,
		MaxTurns: 1, Stream: false, SessionID: "judge:" + orchID,
		Sink:            &digestSink{rt: rt, agentID: orchID, role: "judge"},
		NoPromptCaching: rt.o.opts.NoPromptCaching, Limits: rt.o.opts.Limits, Router: rtr,
		Hints: rt.judgeHints(), Gate: rt.loopGateFor(apiModel),
	}
	res, err := loop.Run(jctx, []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock(rt.redact(userPrompt)))})
	if err != nil {
		return "", err
	}
	return rt.redact(res.Text), nil
}

// runJudgeACP runs one tool-less prompt in an isolated ephemeral ACP session
// (no MCP servers, read-only/ask mode when advertised, and a handler that
// denies every permission request and file access). Using a separate session
// prevents deadlocks during mid-turn request_input and avoids polluting the
// orchestrator's own ACP conversation.
func (rt *runtime) runJudgeACP(ctx context.Context, t acpTarget, system, userPrompt string) (string, error) {
	cwd := ""
	if len(rt.folders) > 0 {
		cwd = rt.folders[0].Path
	}
	ag := t.agent
	client, err := acp.Start(ctx, acp.Spec{
		Command: ag.Command, Args: ag.ArgsFor(t.model), Env: t.processEnv(), Dir: cwd, Name: ag.ID, Redact: rt.redact,
	})
	if err != nil {
		return "", startFailure(t, err)
	}
	defer client.Close()
	sess, err := client.NewSession(ctx, cwd, nil, acp.RunOptions{
		Model: t.model, ModelRequired: t.requested, ModelApplied: t.model != "" && len(ag.ModelArg) > 0,
		AuthHint: ag.Hint, Auth: authPolicy(ag),
		OnModels: func(m []acp.AdvertisedModel, cur string) { rt.o.noteAdvertised(ag.ID, m, cur) },
	})
	if err != nil {
		return "", acpFailure(ag, false, err)
	}
	if err := secureJudgeMode(ctx, client.SetMode, sess.ID, sess.Modes, sess.Mode); err != nil {
		return "", err
	}
	prompt := system + "\n\n" + rt.redact(userPrompt) +
		"\n\nDo NOT call any tools, do NOT read or edit files, and do NOT run commands. Reply with ONLY the JSON object."
	h := &judgeACPHandler{rt: rt}
	stop, err := client.PromptWith(ctx, sess.ID, prompt, nil, h)
	if err != nil {
		return "", fmt.Errorf("judge ACP prompt: %w", err)
	}
	if stop != acp.StopEndTurn {
		return "", fmt.Errorf("judge agent stopped with %q", stop)
	}
	return h.answer(), nil
}

// pickJudgeACPMode chooses the safest non-self-approving session mode for the
// ephemeral tool-less ACP judge: ask/read-only first, then plan, then an asking
// (non-self-approving) mode if the agent started in a self-approving mode.
func pickJudgeACPMode(modes []acp.SessionMode, current string) string {
	if target := pickSessionMode(modes, projectstore.ModeAsk); target != "" {
		return target
	}
	if target := pickSessionMode(modes, projectstore.ModePlan); target != "" {
		return target
	}
	if selfApproving(current) {
		return askingMode(modes)
	}
	return ""
}

// secureJudgeMode moves the judge's ephemeral session to the mode
// pickJudgeACPMode chose. It fails closed: a judge that would stay in a
// self-approving mode (bypassPermissions, yolo, auto...) is not run, because
// there the agent may use tools without asking and only the prompt would hold
// it back. A judge already in an asking mode keeps running when the switch
// fails: it must ask before any tool, and judgeACPHandler refuses every request.
func secureJudgeMode(ctx context.Context, setMode func(ctx context.Context, sessionID, modeID string) error, sessionID string, modes []acp.SessionMode, current string) error {
	target := pickJudgeACPMode(modes, current)
	if target == "" || target == current {
		if selfApproving(current) {
			return fmt.Errorf("autopilot judge: the agent started in the self-approving mode %q and offers no mode that asks first; not running it", current)
		}
		return nil
	}
	if err := setMode(ctx, sessionID, target); err != nil {
		if selfApproving(current) {
			return fmt.Errorf("autopilot judge: could not leave the self-approving mode %q for %q: %w", current, target, err)
		}
		slog.Warn("autopilot judge: could not switch the session mode; continuing in an asking mode with every request refused",
			"mode", current, "target", target, "err", err)
	}
	return nil
}

type judgeACPHandler struct {
	rt   *runtime
	mu   sync.Mutex
	text strings.Builder
}

func (h *judgeACPHandler) AgentText(_ context.Context, text string) {
	h.mu.Lock()
	h.text.WriteString(text)
	h.mu.Unlock()
}

func (h *judgeACPHandler) answer() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.rt.redact(h.text.String())
}

func (h *judgeACPHandler) ToolCall(context.Context, acp.ToolCall)             {}
func (h *judgeACPHandler) ToolCallUpdate(context.Context, acp.ToolCallUpdate) {}
func (h *judgeACPHandler) Usage(context.Context, acp.Usage)                   {}

func (h *judgeACPHandler) RequestPermission(_ context.Context, req acp.PermissionRequest) string {
	if o, ok := req.FirstOption(acp.RejectOnce, acp.RejectAlways); ok {
		return o.ID
	}
	return ""
}

func (h *judgeACPHandler) ReadTextFile(context.Context, acp.ReadTextFileParams) (string, error) {
	return "", errors.New("refused: the Autopilot judge has no tool access; respond with JSON only")
}

func (h *judgeACPHandler) WriteTextFile(context.Context, acp.WriteTextFileParams) error {
	return errors.New("refused: the Autopilot judge has no tool access; respond with JSON only")
}

// buildAutopilotContext assembles the redacted project brief, pinned plan,
// conversation history (with the human's requirements preserved), and latest
// turn work summary for the tool-less judge.
func (rt *runtime) buildAutopilotContext(ctx context.Context, orchID, latestReply string) string {
	var b strings.Builder
	b.WriteString("Project context:\n")
	b.WriteString(strings.TrimSpace(rt.brief()))
	b.WriteString("\n")
	if strings.TrimSpace(rt.planText) != "" {
		b.WriteString("\nApproved plan:\n")
		b.WriteString(clipMiddleChars(strings.TrimSpace(rt.planText), 4000))
		b.WriteString("\n")
	}
	c, cancel := dbCtx(ctx)
	defer cancel()
	msgs, err := rt.db.LiveMessages(c, orchID)
	if err == nil && len(msgs) > 0 {
		comp, ok, _ := rt.db.LatestCompaction(c, orchID)
		if hasUsableCompaction(comp, ok) {
			if summary := strings.TrimSpace(comp.Summary); summary != "" {
				b.WriteString("\nEarlier conversation summary:\n")
				b.WriteString(clipMiddleChars(summary, 4000))
				b.WriteString("\n")
			}
			var post []projectstore.Message
			for _, m := range msgs {
				if m.ID > comp.UptoMessageID {
					post = append(post, m)
				}
			}
			msgs = post
		}
		if conv := formatJudgeConversation(msgs); conv != "" {
			b.WriteString("\nConversation history:\n")
			b.WriteString(conv)
			b.WriteString("\n")
		}
	}
	w := rt.turnWork(projectstore.StatusCompleted, latestReply)
	if len(w.Changed) > 0 || w.Commands > 0 || len(w.SubAgents) > 0 {
		b.WriteString("\nWork observed in this turn:\n")
		if len(w.Changed) > 0 {
			b.WriteString("- Files changed: " + strings.Join(w.Changed, ", ") + "\n")
		}
		if w.Commands > 0 {
			b.WriteString(fmt.Sprintf("- State-changing commands run: %d\n", w.Commands))
		}
		if len(w.SubAgents) > 0 {
			b.WriteString("- Sub-agents delegated: " + strings.Join(w.SubAgents, "; ") + "\n")
		}
	}
	if r := strings.TrimSpace(latestReply); r != "" {
		b.WriteString("\nLatest assistant reply:\n")
		b.WriteString(clipMiddleChars(r, 6000))
		b.WriteString("\n")
	}
	return rt.redact(b.String())
}

// formatJudgeConversation packs stored messages for the Autopilot judge,
// clearly distinguishing human messages from prior Autopilot replies and
// summarizing tool calls / answered request_input forms.
func formatJudgeConversation(msgs []projectstore.Message) string {
	type judgeEntry struct {
		line       string
		isHumanReq bool
	}
	inputTitles := map[string]string{}
	var entries []judgeEntry
	for _, m := range msgs {
		if m.Command == ReportCommand {
			continue
		}
		if m.Role == "assistant" {
			var toolNames []string
			for _, blk := range m.Content {
				if blk.Type != "tool_use" {
					continue
				}
				if title, ok := isRequestInputCall(blk); ok && blk.ID != nil {
					inputTitles[*blk.ID] = title
				} else if blk.Name != nil && *blk.Name != "" {
					toolNames = append(toolNames, *blk.Name)
				}
			}
			t := strings.TrimSpace(messageText(m))
			if t != "" {
				entries = append(entries, judgeEntry{line: "assistant: " + t})
			} else if len(toolNames) > 0 {
				entries = append(entries, judgeEntry{line: "assistant (tools): " + strings.Join(toolNames, ", ")})
			}
			continue
		}
		if m.Role == "user" {
			if t := strings.TrimSpace(messageText(m)); t != "" {
				if m.Command == AutopilotCommand {
					entries = append(entries, judgeEntry{line: "autopilot: " + t})
				} else {
					entries = append(entries, judgeEntry{line: "human: " + t, isHumanReq: m.Command == ""})
				}
			}
			for _, blk := range m.Content {
				if blk.Type != "tool_result" || blk.ToolUseID == nil || blk.Content == nil || (blk.IsError != nil && *blk.IsError) {
					continue
				}
				if title, ok := inputTitles[*blk.ToolUseID]; ok {
					if summary := formatInputRecap(title, *blk.Content); summary != "" {
						entries = append(entries, judgeEntry{line: summary})
					}
				}
			}
		}
	}
	if len(entries) == 0 {
		return ""
	}
	// Pin the first human requirement so it is never dropped on long runs.
	firstHumanIdx := -1
	for i, e := range entries {
		if e.isHumanReq {
			firstHumanIdx = i
			break
		}
	}
	raw := make([]recapEntry, len(entries))
	for i, e := range entries {
		raw[i] = recapEntry{line: e.line, isUserRequest: e.isHumanReq}
	}
	packed := packRecapEntries(raw, autopilotContextCap, autopilotMaxEntries)
	if firstHumanIdx >= 0 {
		firstLine := clipMiddleChars(entries[firstHumanIdx].line, autopilotEntryCap)
		if !strings.Contains(packed, firstLine) {
			packed = firstLine + "\n…\n" + packed
		}
	}
	return packed
}

// judgeNextStep evaluates a completed Autopilot turn and decides whether to
// continue automatically with a follow-up message, stop cleanly ("done"), or
// surface a pause/escalation notice to the user.
func (rt *runtime) judgeNextStep(ctx context.Context, orch projectstore.Agent, reply string) (nextMsg string, notice *usererr.Error) {
	if ctx.Err() != nil {
		return "", nil
	}
	maxSteps := rt.o.autopilotMaxSteps()
	if rt.o.autopilotStepCount(rt.key()) >= maxSteps {
		return "", usererr.AutopilotPaused(maxSteps)
	}
	rt.activity(orch.ID, activity.Thinking, "Autopilot reviewing progress", "")
	prompt := rt.buildAutopilotContext(ctx, orch.ID, reply) +
		fmt.Sprintf("\nAutopilot step %d of %d. Decide whether to continue, mark done, or escalate to the human.",
			rt.o.autopilotStepCount(rt.key())+1, maxSteps)
	raw, err := rt.runJudgeLLM(ctx, orch.ID, autopilotTurnSystemPrompt, prompt)
	if err != nil {
		if ctx.Err() != nil {
			return "", nil
		}
		slog.Warn("autopilot judge call failed", "project", rt.pid(), "err", err)
		return "", usererr.AutopilotEscalated("Judge model call failed: " + err.Error())
	}
	d, err := parseAutopilotDecision(raw)
	if err != nil {
		slog.Warn("autopilot judge returned invalid decision", "project", rt.pid(), "err", err)
		return "", usererr.AutopilotEscalated("Judge returned an unreadable decision.")
	}
	switch d.Action {
	case "continue":
		return d.Message, nil
	case "done":
		return "", nil
	default:
		return "", usererr.AutopilotEscalated(d.Reason)
	}
}

// judgeInputForm attempts to answer a non-secret request_input form via the
// tool-less Autopilot judge. It returns (res, true) only when the form has no
// password fields, the per-turn input budget allows it, the judge submits valid
// typed values passing inputs.CheckAnswer, and no secrets are involved.
// Otherwise it returns (zero, false) so the caller falls back to the human form.
func (rt *runtime) judgeInputForm(ctx context.Context, a projectstore.Agent, in requestInputArgs, schema inputs.Schema) (inputs.Result, bool) {
	if rt.mode != projectstore.ModeAutopilot || ctx.Err() != nil {
		return inputs.Result{}, false
	}
	if hasPasswordField(schema) {
		return inputs.Result{}, false
	}
	rt.autopilotInputMu.Lock()
	defer rt.autopilotInputMu.Unlock()
	if ctx.Err() != nil {
		return inputs.Result{}, false
	}
	if int(rt.autopilotInputs.Load()) >= maxAutopilotInputsPerTurn {
		return inputs.Result{}, false
	}
	orchID := a.ID
	if a.ParentID != nil {
		c, cancel := dbCtx(ctx)
		if root, err := rt.db.RootAgent(c, rt.sessionID); err == nil {
			orchID = root.ID
		}
		cancel()
	}
	rt.activity(a.ID, activity.Thinking, "Autopilot answering question", "")
	schemaJSON, err := json.Marshal(schema)
	if err != nil {
		return inputs.Result{}, false
	}
	var prompt strings.Builder
	prompt.WriteString(rt.buildAutopilotContext(ctx, orchID, ""))
	prompt.WriteString("\nOpen request_input form:\n")
	prompt.WriteString("Title: " + in.Title + "\n")
	if in.Reason != "" {
		prompt.WriteString("Reason: " + in.Reason + "\n")
	}
	prompt.WriteString("JSON Schema:\n" + string(schemaJSON) + "\n")
	raw, err := rt.runJudgeLLM(ctx, orchID, autopilotInputSystemPrompt, prompt.String())
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("autopilot input judge failed; escalating form to user", "project", rt.pid(), "title", in.Title, "err", err)
		}
		return inputs.Result{}, false
	}
	d, err := parseAutopilotInputDecision(raw)
	if err != nil || d.Action != "submit" {
		if err != nil {
			slog.Warn("autopilot input judge returned invalid JSON; escalating form to user", "project", rt.pid(), "title", in.Title, "err", err)
		}
		return inputs.Result{}, false
	}
	res, errs := inputs.CheckAnswer(schema, inputs.Answer{Values: d.Values})
	if errs != nil || len(res.Secrets) > 0 {
		slog.Warn("autopilot input answer failed schema validation; escalating form to user", "project", rt.pid(), "title", in.Title, "errors", errs)
		return inputs.Result{}, false
	}
	rt.autopilotInputs.Add(1)
	return res, true
}
