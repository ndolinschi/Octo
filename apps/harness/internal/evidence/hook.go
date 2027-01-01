package evidence

import (
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// ReadOnlyOK classifies shell commands the harness treats as non-privileged reads.
type ReadOnlyOK func(command string) bool

var (
	globalLog     *Log
	readOnlyCheck ReadOnlyOK
)

// SetGlobal installs the process-wide evidence log (harness serve).
func SetGlobal(l *Log) { globalLog = l }

// Global returns the process-wide log.
func Global() *Log { return globalLog }

// SetReadOnlyCheck wires orchestrator read-only command policy for PrivilegedCommand.
func SetReadOnlyCheck(fn ReadOnlyOK) { readOnlyCheck = fn }

// BindConfineHooks records workspace boundary denials from tools/local.
func BindConfineHooks() {
	local.SetBoundaryObserver(func(workspace, rel, abs string, err error) {
		if err == nil || globalLog == nil {
			return
		}
		act := RequestActor()
		rule, reason := classifyBoundaryErr(err)
		if strings.Contains(rel, "..") {
			rule = RulePathTraversal
		}
		globalLog.Record(Input{
			ProjectID: act.ProjectID,
			SessionID: act.SessionID,
			Actor:     act.AgentID,
			Action:    ActionBoundaryCheck,
			Cwd:       workspace,
			Paths:     []string{rel, abs},
			Decision:  DecisionDenied,
			Reason:    reason,
			RuleID:    rule,
		})
	})
}

func classifyBoundaryErr(err error) (rule, reason string) {
	reason = err.Error()
	switch {
	case strings.Contains(reason, "path escapes workspace"):
		return RuleSymlinkEscape, reason
	case strings.Contains(reason, "data directory"):
		return RuleProtectedData, reason
	case strings.Contains(reason, ".git"):
		return RuleGitPath, reason
	default:
		return "boundary.denied", reason
	}
}

// RecordBlocked logs a denied tool pipeline or boundary block.
func RecordBlocked(act Actor, action, cwd, command, path, reason, ruleID string) {
	if globalLog == nil {
		return
	}
	paths := pathIf(path)
	globalLog.Record(Input{
		ProjectID: act.ProjectID, SessionID: act.SessionID, Actor: act.AgentID,
		Action: action, Cwd: cwd, Paths: paths, CommandArgv: RedactArgv(command),
		Decision: DecisionDenied, Reason: reason, RuleID: ruleID,
	})
}

// RecordPrivileged logs a shell or similar privileged action outcome.
func RecordPrivileged(act Actor, cwd, command string, allowed bool, reason, ruleID string) {
	if globalLog == nil {
		return
	}
	dec := DecisionDenied
	if allowed {
		dec = DecisionAllowed
	}
	if ruleID == "" && !allowed {
		ruleID = RuleApprovalDenied
	}
	if ruleID == "" && allowed {
		ruleID = RuleApprovalAllowed
	}
	globalLog.Record(Input{
		ProjectID:   act.ProjectID,
		SessionID:   act.SessionID,
		Actor:       act.AgentID,
		Action:      ActionPrivilegedCommand,
		CommandArgv: RedactArgv(command),
		Cwd:         cwd,
		Decision:    dec,
		Reason:      reason,
		RuleID:      ruleID,
	})
}

// RecordApproval logs an approval card outcome.
func RecordApproval(act Actor, tool, command string, allowed bool, reason, ruleID string) {
	if globalLog == nil {
		return
	}
	dec := DecisionDenied
	if allowed {
		dec = DecisionAllowed
	}
	globalLog.Record(Input{
		ProjectID:   act.ProjectID,
		SessionID:   act.SessionID,
		Actor:       act.AgentID,
		Action:      ActionApprovalDecision,
		CommandArgv: RedactArgv(command),
		Paths:       pathIf(tool),
		Decision:    dec,
		Reason:      reason,
		RuleID:      ruleID,
	})
}

func pathIf(tool string) []string {
	if tool == "" {
		return nil
	}
	return []string{tool}
}

// IsPrivileged reports whether command should be treated as privileged for logging.
func IsPrivileged(command string) bool {
	return PrivilegedCommand(command, readOnlyCheck)
}
