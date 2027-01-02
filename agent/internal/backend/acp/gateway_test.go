package acp

import "testing"

func TestLocateSearch(t *testing.T) {
	call := func(name string, in map[string]any) map[string]any {
		return map[string]any{"name": name, "rawInput": in}
	}
	for _, c := range []struct {
		call map[string]any
		want string
	}{
		{call("Grep", map[string]any{"pattern": "../x"}), "/w"},
		{call("Glob", map[string]any{"pattern": "**/*.go"}), "/w"},
		{call("Glob", map[string]any{"pattern": "/etc/*"}), "/etc"},
		{call("Glob", map[string]any{"pattern": "../../other/*.key"}), "/other"},
		{call("Glob", map[string]any{"pattern": "*.go", "path": "/p"}), "/p"},
		{call("Grep", map[string]any{"pattern": "a", "path": "/p"}), "/p"},
	} {
		got := locateSearch("/w/x", c.call)
		want := c.want
		if want == "/w" {
			want = "/w/x"
		}
		locs, _ := got["locations"].([]any)
		if len(locs) != 1 || getStr(locs[0].(map[string]any), "path") != want {
			t.Errorf("%v: %v, want %s", c.call["rawInput"], locs, want)
		}
	}
	if got := locateSearch("/w", call("Bash", nil)); got["locations"] != nil {
		t.Error("only a search is located")
	}
}
