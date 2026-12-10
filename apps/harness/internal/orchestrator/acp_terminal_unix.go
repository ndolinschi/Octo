//go:build unix

package orchestrator

import (
	"os/exec"
	"syscall"
)

func setTerminalProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}
