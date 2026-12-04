//go:build !unix

package acp

import "os/exec"

func setProcessGroup(*exec.Cmd) {}

func termGroup(*exec.Cmd) bool { return false }

func killGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		// shortcut: the process may already be gone; nothing to report.
		_ = cmd.Process.Kill()
	}
}
