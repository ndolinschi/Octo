//go:build !unix

package extensions

import "os/exec"

func setProcessGroup(*exec.Cmd) {}
