//go:build unix

package terminal

import (
	"context"
	"errors"
	"strings"
	"syscall"
	"testing"
	"time"
)

type exitStatus int

func (e exitStatus) Error() string { return "exit status" }
func (e exitStatus) ExitCode() int { return int(e) }

// exitProcess exits when the test says so.
type exitProcess struct{ exit chan error }

func (p exitProcess) Wait() error         { return <-p.exit }
func (p exitProcess) Signal(Signal) error { return nil }
func (p exitProcess) Pid() int            { return 1 }

func newExitingTerminal() (*Terminal, *fakePty, exitProcess) {
	fp, proc := newFakePty(), exitProcess{make(chan error, 1)}
	t := newTerminal("fake", "ws1", ".", "/bin/sh", 80, 24, fp, &fakeResizer{}, proc, nil, nil)
	t.start()
	return t, fp, proc
}

func waitExit(t *testing.T, term *Terminal) Snapshot {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := term.Wait(ctx); err != nil {
		t.Fatalf("the terminal did not end: %v", err)
	}
	return term.Snapshot()
}

func wantExit(t *testing.T, s Snapshot, code int) {
	t.Helper()
	if s.ExitCode == nil || *s.ExitCode != code || s.Signal != nil {
		t.Fatalf("exitCode %v, signal %q; want %d and none", s.ExitCode, derefStr(s.Signal), code)
	}
}

func TestExitStatusWinsOverReadError(t *testing.T) {
	term, fp, proc := newExitingTerminal()
	fp.readErr = syscall.EIO
	close(fp.data)
	time.Sleep(50 * time.Millisecond)
	proc.exit <- exitStatus(3)
	wantExit(t, waitExit(t, term), 3)
}

func TestOutputLeftAtExitIsRead(t *testing.T) {
	term, fp, proc := newExitingTerminal()
	proc.exit <- nil
	time.Sleep(50 * time.Millisecond)
	fp.produce([]byte("last words"))
	close(fp.data)
	wantExit(t, waitExit(t, term), 0)
	if got := string(term.RingContent()); got != "last words" {
		t.Fatalf("kept %q of the output", got)
	}
}

func TestExitDoesNotWaitForAViewerOutOfCredit(t *testing.T) {
	term, fp, proc := newExitingTerminal()
	term.Attach("v1", int64Ptr(0))
	for range CreditWindow / MaxOutputFrame {
		fp.produce(make([]byte, MaxOutputFrame))
	}
	proc.exit <- nil
	fp.produce([]byte("end"))
	wantExit(t, waitExit(t, term), 0)
	if !strings.HasSuffix(string(term.RingContent()), "end") {
		t.Fatal("what was printed before the exit is missing")
	}
}

func TestPtyEndingWithoutAnExitStillEndsTheTerminal(t *testing.T) {
	term, fp, proc := newExitingTerminal()
	defer func() { proc.exit <- nil }()
	term.hangupWait = 50 * time.Millisecond
	fp.readErr = errors.New("gone")
	close(fp.data)
	if s := waitExit(t, term); s.ExitCode != nil || derefStr(s.Signal) != "gone" {
		t.Fatalf("exitCode %v, signal %q", s.ExitCode, derefStr(s.Signal))
	}
}

// openShell runs commands in a real shell on a real PTY.
func openShell(t *testing.T, input string) *Terminal {
	t.Helper()
	t.Setenv("TMPDIR", itTmpDir(t))
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("HOME", t.TempDir())
	term, err := Open(OpenConfig{ID: "t", WorkspaceRoot: t.TempDir()})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { term.Close(true) })
	if _, err := term.Write([]byte(input)); err != nil {
		t.Fatalf("Write: %v", err)
	}
	return term
}

func TestShellExitStatus(t *testing.T) {
	wantExit(t, waitExit(t, openShell(t, "exit 3\n")), 3)
}

func TestShellLastOutputIsKept(t *testing.T) {
	term := openShell(t, "echo last-$((40+2)); exit\n")
	wantExit(t, waitExit(t, term), 0)
	if !strings.Contains(string(term.RingContent()), "last-42") {
		t.Fatalf("output lost: %q", term.RingContent())
	}
}

// A job left in the background holds the terminal open: the exit does not wait
// for it, and the read ends with the terminal.
func TestShellExitWithABackgroundJob(t *testing.T) {
	term := openShell(t, "trap '' HUP; sleep 8 & exit 3\n")
	start := time.Now()
	wantExit(t, waitExit(t, term), 3)
	if took := time.Since(start); took > 4*time.Second {
		t.Fatalf("the exit took %v", took)
	}
	select {
	case <-term.readDone:
	case <-time.After(2 * time.Second):
		t.Fatal("the read loop outlived the terminal")
	}
}
