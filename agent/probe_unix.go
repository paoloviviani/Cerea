//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

// killGroupOnCancel makes a probe that times out take what it started with it.
func killGroupOnCancel(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
}
