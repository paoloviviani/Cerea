//go:build unix

package main

import (
	"errors"
	"os"
	"syscall"
)

// flock is syscall.Flock, swapped in tests.
var flock = syscall.Flock

// lockDir takes an exclusive advisory lock on a directory and blocks until it is held. mcp.json's
// editors lock its directory: the file itself is replaced by each write, and a lock file would be
// one more file beside the user's. Where the filesystem has no locks (some network and FUSE mounts)
// the edit goes on without one.
func lockDir(dir string) (unlock func(), err error) {
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	for {
		err = flock(int(f.Fd()), syscall.LOCK_EX)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	if errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.ENOLCK) {
		_ = f.Close()
		return func() {}, nil
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}, nil
}
