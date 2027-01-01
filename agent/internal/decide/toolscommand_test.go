package decide

import (
	"testing"

	"galopin/internal/permrules"
)

func TestTheToolsCommandIsAlwaysAsked(t *testing.T) {
	p, ws := Policy{}, t.TempDir()
	auto := State{Mode: permrules.Ask, Auto: true, AutoRun: map[Class]bool{ClassCommand: true}}
	run := func(cmd string) Request {
		return Request{Key: "bash", Patterns: []string{cmd}, Command: cmd, Workspace: ws}
	}
	for _, cmd := range []string{"galopin tools-mcp", "echo x | /opt/galopin tools-mcp --state-dir /tmp/s", "sh -c 'Galopin tools-mcp'"} {
		if got := Decide(p, auto, run(cmd)); got.Verdict != Card {
			t.Errorf("%s: %v (%s), want a card", cmd, got.Verdict, got.Step)
		}
	}
	for _, cmd := range []string{"galopin version", "npm run tools-mcp"} {
		if got := Decide(p, auto, run(cmd)); got.Verdict != Once {
			t.Errorf("%s: %v (%s), want it to run", cmd, got.Verdict, got.Step)
		}
	}
}
