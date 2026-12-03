//go:build !unix

package files

import "os/exec"

// ownProcessGroup: only git itself is stopped on a timeout here.
func ownProcessGroup(cmd *exec.Cmd) {}
