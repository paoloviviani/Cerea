package main

import (
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

// A delivery that is refused while the spawner's own report is still on its way
// loses neither.
func TestARefusedDeliveryKeepsTheSpawnersOwnReport(t *testing.T) {
	r := reportRig(t)
	at := r.mc.agentTools
	child := r.spawn(map[string]any{})
	var held []func()
	at.async = func(f func()) { held = append(held, f) }
	r.finishTurn(child, "Parser fixed.")
	r.refuseSends(child, notSent)
	r.cb.mu.Lock()
	r.cb.checkErr = notSent
	r.cb.mu.Unlock()
	at.enqueue(child, reportItem{Kind: "report", Delegate: "peer", Title: "Peer", Text: "one"})
	r.cb.mu.Lock()
	r.cb.checkErr = nil
	r.cb.mu.Unlock()
	for _, f := range held {
		f()
	}
	if got := r.toCaller(); len(got) != 1 || !strings.Contains(got[0].prompt.Text, "Parser fixed.") {
		t.Fatalf("delivered to the spawner: %+v", got)
	}
	if q := r.queued(child); len(q) != 1 {
		t.Errorf("queue = %+v, want the refused one kept", q)
	}
}

func TestRefusedDeliveriesBackOffAndLogChanges(t *testing.T) {
	base := 2 * time.Second
	for n, want := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 10 * time.Minute, 10 * time.Minute} {
		if got := refusedWait(base, n); got != want {
			t.Errorf("wait %d = %s, want %s", n, got, want)
		}
	}
	r := reportRig(t)
	at := r.mc.agentTools
	at.retryBase = time.Hour
	child := r.spawn(map[string]any{})
	r.refuseSends("caller", notSent)
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := os.Stderr
	os.Stderr = write
	r.finishTurn(child, "Parser fixed.")
	for range 3 {
		at.flush("caller")
	}
	r.refuseSends("caller", nil)
	at.flush("caller")
	os.Stderr = stderr
	_ = write.Close()
	out, _ := io.ReadAll(read)
	for _, line := range []string{"is waiting", "sent after waiting"} {
		if n := strings.Count(string(out), line); n != 1 {
			t.Errorf("%q logged %d times in:\n%s", line, n, out)
		}
	}
	at.reports.mu.Lock()
	defer at.reports.mu.Unlock()
	if len(at.reports.flushing) != 0 {
		t.Errorf("flushing = %v, want it empty", at.reports.flushing)
	}
}
