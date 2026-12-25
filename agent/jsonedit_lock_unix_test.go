//go:build unix

package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// fakeFlock answers lockDir's calls with errs in turn, then with success.
func fakeFlock(t *testing.T, errs ...error) *int {
	t.Helper()
	calls := 0
	orig := flock
	t.Cleanup(func() { flock = orig })
	flock = func(int, int) error {
		calls++
		if calls <= len(errs) {
			return errs[calls-1]
		}
		return nil
	}
	return &calls
}

func TestEditGoesOnWhereTheFilesystemHasNoLocks(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.ENOTSUP, syscall.EOPNOTSUPP, syscall.ENOLCK} {
		fakeFlock(t, errno)
		path := filepath.Join(t.TempDir(), "mcp.json")
		if _, err := editMcpServers(path, "x", []byte(`{}`)); err != nil {
			t.Errorf("%v: %v", errno, err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%v: nothing written: %v", errno, err)
		}
	}
}

func TestLockRetriesWhenInterruptedAndFailsOnOtherErrors(t *testing.T) {
	calls := fakeFlock(t, syscall.EINTR, syscall.EINTR)
	unlock, err := lockDir(t.TempDir())
	if err != nil || *calls != 3 {
		t.Fatalf("err %v after %d calls", err, *calls)
	}
	unlock()
	fakeFlock(t, syscall.EBADF)
	if _, err := lockDir(t.TempDir()); err == nil {
		t.Error("EBADF was ignored")
	}
}
