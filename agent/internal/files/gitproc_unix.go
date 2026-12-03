//go:build unix

package files

import (
	"os/exec"
	"syscall"
)

// ownProcessGroup puts git (and the hooks it starts) in their own process
// group, so a timeout can stop the whole tree and not only git.
func ownProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
