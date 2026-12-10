//go:build !unix

package orchestrator

import "os/exec"

func setTerminalProcessGroup(*exec.Cmd) {}
