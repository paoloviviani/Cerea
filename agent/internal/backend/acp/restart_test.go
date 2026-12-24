package acp

import (
	"context"
	"io"
	"testing"
	"time"

	"galopin/internal/backend"
)

// The end of the agent process is said the same way the materializer says it, so
// the app keeps the turn marked as failed through the idle that follows.
func TestAPromptCutShortByTheAgentEndingSaysSo(t *testing.T) {
	b, fa := newTestBackend(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events, err := b.Subscribe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	sess, err := b.CreateSession(ctx, dir, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Prompt(ctx, dir, sess.ID, backend.Prompt{Text: "go"}); err != nil {
		t.Fatal(err)
	}
	<-fa.promptReqs
	b.mu.Lock()
	conn := b.conn
	b.mu.Unlock()
	conn.failPending(io.EOF)

	got := drainEvents(t, events, sess.ID, 5*time.Second, isIdle)
	var said []backend.Event
	for _, e := range got {
		if e.Kind == backend.EventError {
			said = append(said, e)
		}
	}
	if len(said) != 1 || said[0].ErrorCode != backend.ProcessRestartedCode || said[0].ErrorMessage != backend.ProcessRestartedMessage {
		t.Errorf("errors = %+v, want the one process_restarted error", said)
	}
}

// A prompt cannot be sent before the old process's turns are ended: the
// connection is published only after that.
func TestANewConnectionIsPublishedAfterTheOldOnesTurnsAreEnded(t *testing.T) {
	agentReads, backendWrites := io.Pipe()
	backendReads, agentWrites := io.Pipe()
	b := New(Config{Command: []string{"fake-agent"}, Logf: t.Logf})
	published := make(chan bool, 1)
	b.OnProcessStart(func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		published <- b.conn != nil
	})
	fa := newFakeAgent(t, agentWrites)
	go fa.conn.readLoop(agentReads)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		_ = backendWrites.Close()
		_ = agentWrites.Close()
	})
	go func() { _ = b.serveConn(ctx, backendReads, backendWrites) }()
	select {
	case already := <-published:
		if already {
			t.Error("the connection was published before the process start was said")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the process start was never said")
	}
}
