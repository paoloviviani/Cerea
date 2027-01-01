package main

import (
	"errors"
	"testing"
	"time"
)

// One reading runs at a time, a recent one is enough unless the user asks, and
// what the user asks for never makes do with a reading they did not ask for.
func TestModelReads(t *testing.T) {
	var r modelReads
	gate, reads := make(chan struct{}), make(chan bool, 9)
	read := func(asked bool) func() error {
		return func() error { reads <- asked; <-gate; return errors.New("x") }
	}
	first := r.begin("a", false, read(false))
	if r.begin("a", false, read(false)) != first {
		t.Error("a second reading beside the first")
	}
	asked := r.begin("a", true, read(true))
	if asked == first || r.begin("a", true, read(true)) != asked || r.begin("a", false, read(false)) != asked {
		t.Error("the asked reading is not one of its own, or not shared")
	}
	if other := r.begin("b", false, read(false)); other == nil || other == asked {
		t.Error("another agent waits for this one")
	}
	close(gate)
	<-asked.done
	if asked.err == nil || first.err == nil {
		t.Error("the error is lost")
	}
	if r.begin("a", false, read(false)) != nil {
		t.Error("read again although recent")
	}
	again := r.begin("a", true, read(true))
	if again == nil {
		t.Fatal("asked: not read again")
	}
	<-again.done
	defer func(d time.Duration) { modelsFresh = d }(modelsFresh)
	modelsFresh = 0
	if r.begin("a", false, read(false)) == nil {
		t.Error("not read again although old")
	}
}
