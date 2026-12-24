//go:build linux

package terminal

import (
	"os"
	"syscall"
)

// shellProcAttr makes the shell a session leader on its PTY (Setsid,
// Setctty) and asks the kernel to SIGHUP it if galopin dies, even on a
// hard crash (Pdeathsig, Linux only).
func shellProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setsid: true, Setctty: true, Pdeathsig: syscall.SIGHUP}
}

// interruptible returns the PTY's master in a form whose Close ends a read in
// progress, even while something still holds the other side open: sizing it
// left it in blocking mode. It closes f.
func interruptible(f *os.File) (*os.File, error) {
	defer f.Close()
	// Under ForkLock, so that no process started meanwhile inherits the copy.
	syscall.ForkLock.RLock()
	fd, err := syscall.Dup(int(f.Fd()))
	if err == nil {
		syscall.CloseOnExec(fd)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return nil, err
	}
	if err := syscall.SetNonblock(fd, true); err != nil {
		_ = syscall.Close(fd)
		return nil, err
	}
	return os.NewFile(uintptr(fd), f.Name()), nil
}
