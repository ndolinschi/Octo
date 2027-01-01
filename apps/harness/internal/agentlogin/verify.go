package agentlogin

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
)

const verifyTimeout = 30 * time.Second

// verifyLoggedIn runs the manifest login verify argv when set; otherwise it returns "".
func verifyLoggedIn(ctx context.Context, run plugins.LoginRun, dir string, agentEnv map[string]string) string {
	if run.VerifyCommand == "" {
		return ""
	}
	var args []string
	if len(run.VerifyArgv) > 1 {
		args = run.VerifyArgv[1:]
	}
	pctx, cancel := context.WithTimeout(ctx, verifyTimeout)
	defer cancel()
	cmd := exec.CommandContext(pctx, run.VerifyCommand, args...)
	cmd.Dir = dir
	cmd.Env = childenv.Build(os.Environ(), agentEnv)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	if pctx.Err() != nil {
		return StateUnchecked
	}
	if err == nil {
		return StateOK
	}
	return StateNotLoggedIn
}
