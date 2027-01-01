// Package evidence appends tamper-evident audit records for privileged tool
// actions, workspace boundary checks, and approval decisions.
package evidence

import "time"

// Action kinds stored in the local evidence log (wire contract).
const (
	ActionPrivilegedCommand = "privileged_command"
	ActionBoundaryCheck     = "boundary_check"
	ActionApprovalDecision  = "approval_decision"
)

// Decisions for boundary checks and privileged commands.
const (
	DecisionAllowed = "allowed"
	DecisionDenied  = "denied"
)

// Rule IDs for boundary outcomes without a user rule.
const (
	RulePathTraversal   = "boundary.path_traversal"
	RuleSymlinkEscape   = "boundary.symlink_escape"
	RuleProtectedData   = "boundary.protected_data"
	RuleGitPath         = "boundary.git_path"
	RuleModeReadOnly    = "policy.read_only_mode"
	RuleModPolicy       = "policy.mod_tool_policy"
	RuleMiddleware      = "policy.middleware"
	RuleApprovalDenied  = "approval.denied"
	RuleApprovalAllowed = "approval.allowed"
)

// Record is one JSONL evidence line. Hash links lines into a chain.
type Record struct {
	Timestamp   string   `json:"timestamp"`
	ProjectID   string   `json:"projectId,omitempty"`
	SessionID   string   `json:"sessionId,omitempty"`
	Actor       string   `json:"actor,omitempty"`
	Action      string   `json:"action"`
	CommandArgv []string `json:"commandArgv,omitempty"`
	Cwd         string   `json:"cwd,omitempty"`
	Paths       []string `json:"paths,omitempty"`
	Decision    string   `json:"decision"`
	Reason      string   `json:"reason,omitempty"`
	RuleID      string   `json:"ruleId,omitempty"`
	PrevHash    string   `json:"prevHash"`
	Hash        string   `json:"hash"`
}

// Actor holds correlation ids for one evidence record.
type Actor struct {
	ProjectID string
	SessionID string
	AgentID   string
}

// Input is what callers pass before hashing and persistence.
type Input struct {
	ProjectID   string
	SessionID   string
	Actor       string
	Action      string
	CommandArgv []string
	Cwd         string
	Paths       []string
	Decision    string
	Reason      string
	RuleID      string
	At          time.Time
}
