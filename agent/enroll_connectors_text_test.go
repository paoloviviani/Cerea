package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// A connectors machine is paired by Cerea at its first hello, so its enrol text must not send the
// user to confirm or approve anything. (An agent enrolment keeps its confirm wording.)
func TestFinishConnectorsEnrollSaysThereIsNothingToConfirm(t *testing.T) {
	dir := t.TempDir()
	opts := &enrollOptions{creds: filepath.Join(dir, "credentials.json"), connectorsOnly: true}
	var err error
	out := captureStderr(t, func() { err = finishConnectorsEnroll(opts) })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "nothing to confirm") || !strings.Contains(out, "Resources > Connectors") {
		t.Fatalf("connectors enrol text does not say there is nothing to confirm:\n%s", out)
	}
	for _, bad := range []string{"approve this machine", "confirm this machine", "/code panel"} {
		if strings.Contains(out, bad) {
			t.Fatalf("connectors enrol text still says %q:\n%s", bad, out)
		}
	}
}
