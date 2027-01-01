package plugins

import (
	"fmt"
	"maps"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const maxLoginOutputRegexLen = 512

// NoAccountsReason is why an agent whose manifest has no accounts block keeps one login only.
const NoAccountsReason = "Octo knows no documented way to keep a second login of this CLI apart."

// manifestAccounts is an agent's `accounts` block. Env names the variable that
// moves the CLI's config and login folder; Default is the folder used when it
// is not set (shown, not used). The optional fields: ExtraEnv are more
// variables set on every extra account (never on the agent's own entry), Note
// is shown beside the accounts, and Unsupported (without Env) says why the
// agent keeps one login only.
type manifestAccounts struct {
	Env         string            `json:"env"`
	Default     string            `json:"default"`
	ExtraEnv    map[string]string `json:"extraEnv"`
	Note        string            `json:"note"`
	Unsupported string            `json:"unsupported"`
}

// manifestLogin is one entry of auth.login: an interactive argv that logs the
// CLI in. Args is the legacy form (argv, program first); Command is the same
// layout. Env adds variables for this method only (no shell interpolation).
type manifestLogin struct {
	ID         string                `json:"id"`
	Label      string                `json:"label"`
	Args       []string              `json:"args"`
	Command    []string              `json:"command"`
	Env        map[string]string     `json:"env"`
	Kind       string                `json:"kind"`
	Success    *manifestLoginSuccess `json:"success"`
	Verify     *manifestLoginVerify  `json:"verify"`
	TimeoutSec int                   `json:"timeoutSec"`
}

type manifestLoginSuccess struct {
	ExitCode    *int   `json:"exitCode"`
	OutputRegex string `json:"outputRegex"`
}

type manifestLoginVerify struct {
	Command []string `json:"command"`
}

func (m manifestAccounts) unsupported() string { return strings.TrimSpace(m.Unsupported) }

func (m manifestAccounts) validate() error {
	if m.unsupported() != "" {
		if m.Env != "" || len(m.ExtraEnv) > 0 {
			return fmt.Errorf("accounts: env and unsupported exclude each other")
		}
		return nil
	}
	if !envKeyPat.MatchString(m.Env) {
		return fmt.Errorf("accounts.env %q is not a valid variable name", m.Env)
	}
	for _, k := range sortedKeys(m.ExtraEnv) {
		switch v := m.ExtraEnv[k]; {
		case !envKeyPat.MatchString(k):
			return fmt.Errorf("accounts.extraEnv name %q is not a valid variable name", k)
		case k == m.Env:
			return fmt.Errorf("accounts.extraEnv must not set %s, the account folder's variable", k)
		case strings.Contains(v, "$"):
			return fmt.Errorf("accounts.extraEnv %s: $ references are not allowed", k)
		}
	}
	return nil
}

func validateLogins(logins []manifestLogin) error {
	seen := map[string]bool{}
	for i, l := range logins {
		switch {
		case strings.TrimSpace(l.ID) == "":
			return fmt.Errorf("auth.login[%d]: id is required", i)
		case seen[l.ID]:
			return fmt.Errorf("auth.login: duplicate id %q", l.ID)
		case strings.TrimSpace(l.Label) == "":
			return fmt.Errorf("auth.login %q: label is required", l.ID)
		}
		argv, err := loginArgv(l)
		if err != nil {
			return fmt.Errorf("auth.login %q: %w", l.ID, err)
		}
		if err := validateLoginArgv(argv); err != nil {
			return fmt.Errorf("auth.login %q: %w", l.ID, err)
		}
		if err := validateEnv(l.Env); err != nil {
			return fmt.Errorf("auth.login %q env: %w", l.ID, err)
		}
		switch k := strings.TrimSpace(l.Kind); k {
		case "", "device_code", "browser", "interactive":
		default:
			return fmt.Errorf("auth.login %q: kind %q must be device_code, browser or interactive", l.ID, k)
		}
		if l.TimeoutSec < 0 || l.TimeoutSec > 24*3600 {
			return fmt.Errorf("auth.login %q: timeoutSec must be between 0 and 86400", l.ID)
		}
		if l.Success != nil {
			if l.Success.OutputRegex != "" {
				if len(l.Success.OutputRegex) > maxLoginOutputRegexLen {
					return fmt.Errorf("auth.login %q success.outputRegex: longer than %d characters", l.ID, maxLoginOutputRegexLen)
				}
				if _, err := regexp.Compile(l.Success.OutputRegex); err != nil {
					return fmt.Errorf("auth.login %q success.outputRegex: %w", l.ID, err)
				}
			}
		}
		if l.Verify != nil {
			if err := validateLoginArgv(l.Verify.Command); err != nil {
				return fmt.Errorf("auth.login %q verify: %w", l.ID, err)
			}
		}
		seen[l.ID] = true
	}
	return nil
}

func loginArgv(l manifestLogin) ([]string, error) {
	switch {
	case len(l.Command) > 0 && len(l.Args) > 0:
		return nil, fmt.Errorf("set command or args, not both")
	case len(l.Command) > 0:
		return slices.Clone(l.Command), nil
	case len(l.Args) > 0:
		return slices.Clone(l.Args), nil
	default:
		return nil, fmt.Errorf("command or args is required")
	}
}

// validateLoginArgv rejects shell strings: argv only, no newlines, first token required.
func validateLoginArgv(argv []string) error {
	if len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
		return fmt.Errorf("argv[0] must be a command")
	}
	for i, a := range argv {
		if a == "" {
			return fmt.Errorf("argv[%d] must not be empty", i)
		}
		if strings.ContainsAny(a, "\x00\n\r") {
			return fmt.Errorf("argv[%d] must not contain control characters", i)
		}
	}
	if strings.Contains(argv[0], "..") {
		return fmt.Errorf("argv[0] must not contain ..")
	}
	return nil
}

func validateLimitPatterns(patterns []string) error {
	for _, p := range patterns {
		if strings.TrimSpace(p) == "" {
			return fmt.Errorf("limitPatterns: a pattern must not be empty")
		}
		if _, err := regexp.Compile(p); err != nil {
			return fmt.Errorf("limitPatterns: %w", err)
		}
	}
	return nil
}

// validateAccountFields checks the multi-account additions of an agent entry.
func (a manifestAgent) validateAccountFields() error {
	if a.Accounts != nil {
		if err := a.Accounts.validate(); err != nil {
			return err
		}
	}
	if a.Auth != nil {
		if err := validateLogins(a.Auth.Login); err != nil {
			return err
		}
	}
	return validateLimitPatterns(a.LimitPatterns)
}

// validateLoginPaths rejects login and verify commands with a relative or
// absolute path that does not resolve to an executable.
func (a manifestAgent) validateLoginPaths(pluginDir string) error {
	if a.Auth == nil {
		return nil
	}
	for _, l := range a.Auth.Login {
		argv, err := loginArgv(l)
		if err != nil {
			return fmt.Errorf("auth.login %q: %w", l.ID, err)
		}
		if err := validateLoginCommandResolvable(argv, pluginDir, a.SearchPaths, a.Command); err != nil {
			return fmt.Errorf("auth.login %q: %w", l.ID, err)
		}
		if l.Verify != nil && len(l.Verify.Command) > 0 {
			if err := validateLoginCommandResolvable(l.Verify.Command, pluginDir, a.SearchPaths, a.Command); err != nil {
				return fmt.Errorf("auth.login %q verify: %w", l.ID, err)
			}
		}
	}
	return nil
}

func validateLoginCommandResolvable(argv []string, pluginDir string, search []string, agentCommand string) error {
	if len(argv) == 0 {
		return nil
	}
	cmd := argv[0]
	if filepath.IsAbs(cmd) || strings.ContainsAny(cmd, `/\`) {
		if filepath.Clean(cmd) == filepath.Clean(agentCommand) {
			return nil
		}
		if _, ok := resolveCommandIn(cmd, pluginDir, search); !ok {
			return fmt.Errorf("command %q was not found", cmd)
		}
	}
	return nil
}

// populateAccounts fills the account fields of ag from its (validated) manifest entry.
func populateAccounts(ag *Agent, a manifestAgent, dir string) {
	for _, p := range a.LimitPatterns {
		ag.LimitPatterns = append(ag.LimitPatterns, regexp.MustCompile(p)) // validated with the manifest
	}
	switch {
	case a.Accounts == nil:
		ag.AccountUnsupported = NoAccountsReason
	case a.Accounts.unsupported() != "":
		ag.AccountUnsupported = a.Accounts.unsupported()
	case ag.Unsupported != "":
		ag.AccountUnsupported = ag.Unsupported
	default:
		ag.AccountEnv, ag.AccountDefault = a.Accounts.Env, strings.TrimSpace(a.Accounts.Default)
		ag.accountExtraEnv = maps.Clone(a.Accounts.ExtraEnv)
	}
	if a.Accounts != nil {
		ag.AccountNote = strings.TrimSpace(a.Accounts.Note)
	}
	if a.Auth == nil || ag.Unsupported != "" {
		return
	}
	for _, l := range a.Auth.Login {
		argv, err := loginArgv(l)
		if err != nil {
			continue
		}
		path, _ := resolveCommandIn(argv[0], dir, a.SearchPaths)
		lm := LoginMethod{
			ID: l.ID, Label: strings.TrimSpace(l.Label), Args: argv, command: path,
			Kind: strings.TrimSpace(l.Kind), timeout: time.Duration(l.TimeoutSec) * time.Second,
			env: maps.Clone(l.Env),
		}
		if l.Success != nil {
			lm.successExit = l.Success.ExitCode
			if l.Success.OutputRegex != "" {
				lm.successOutput = regexp.MustCompile(l.Success.OutputRegex)
			}
		}
		if l.Verify != nil && len(l.Verify.Command) > 0 {
			vpath, _ := resolveCommandIn(l.Verify.Command[0], dir, a.SearchPaths)
			lm.verifyArgv = slices.Clone(l.Verify.Command)
			lm.verifyCommand = vpath
		}
		ag.Logins = append(ag.Logins, lm)
	}
}
