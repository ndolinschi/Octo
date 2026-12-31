package plugins

import (
	"maps"
	"regexp"
	"slices"
	"time"
)

// LoginMethod is one of the manifest's auth.login entries: a command that logs
// the CLI in interactively. Args is argv (program first); command is argv[0]
// resolved like the agent's own program.
type LoginMethod struct {
	ID    string   `json:"id"`
	Label string   `json:"label"`
	Kind  string   `json:"kind,omitempty"`
	Args  []string `json:"-"`

	command       string
	env           map[string]string
	timeout       time.Duration
	successExit   *int
	successOutput *regexp.Regexp
	verifyArgv    []string
	verifyCommand string
}

// LimitState is a usage or rate limit a real session of the agent ran into.
type LimitState struct {
	ReachedAt time.Time  `json:"reached_at"`
	ResetsAt  *time.Time `json:"resets_at,omitempty"`
}

// LoginRun is how to run one interactive login command from the manifest.
type LoginRun struct {
	Command       string
	Args          []string
	Env           map[string]string
	Kind          string
	Timeout       time.Duration
	SuccessExit   *int
	SuccessOutput *regexp.Regexp
	VerifyArgv    []string
	VerifyCommand string
}

// LoginSpec is how to run one of the agent's interactive login commands
// (method "" is the first). ok is false when the agent has no such command.
func (a Agent) LoginSpec(method string) (command string, args []string, env map[string]string, ok bool) {
	run, ok := a.LoginRun(method)
	if !ok {
		return "", nil, nil, false
	}
	return run.Command, run.Args, run.Env, true
}

// LoginRun returns argv, env and options for a named login method.
func (a Agent) LoginRun(method string) (LoginRun, bool) {
	if a.Unsupported != "" || len(a.Logins) == 0 {
		return LoginRun{}, false
	}
	i := 0
	if method != "" {
		if i = slices.IndexFunc(a.Logins, func(m LoginMethod) bool { return m.ID == method }); i < 0 {
			return LoginRun{}, false
		}
	}
	m := a.Logins[i]
	command := m.command
	if command == "" {
		command = m.Args[0]
	}
	env := maps.Clone(a.ResolvedEnv())
	for k, v := range m.env {
		env[k] = v
	}
	vcmd := m.verifyCommand
	if vcmd == "" && len(m.verifyArgv) > 0 {
		vcmd = m.verifyArgv[0]
	}
	return LoginRun{
		Command: command, Args: slices.Clone(m.Args[1:]), Env: env, Kind: m.Kind, Timeout: m.timeout,
		SuccessExit: m.successExit, SuccessOutput: m.successOutput,
		VerifyArgv: m.verifyArgv, VerifyCommand: vcmd,
	}, true
}
