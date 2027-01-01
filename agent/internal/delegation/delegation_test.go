package delegation

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallNamesTheTools(t *testing.T) {
	dir := t.TempDir()
	if err := Install(dir, "vibe"); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filepath.Join(dir, Name, "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	front := strings.SplitN(string(body), "---", 3)[1]
	for _, tool := range []string{"session_spawn", "session_send", "session_read", "session_committee", "schedule_create"} {
		if !strings.Contains(front, tool) {
			t.Errorf("the description does not name %s", tool)
		}
	}
	for _, name := range []string{"mcp_galopin", "search_tool_functions", "tools.mcp_galopin.NAME", "run_typescript"} {
		if !strings.Contains(string(body), name) {
			t.Errorf("the skill does not say %s for Vibe", name)
		}
	}
	if err := Remove(dir, "vibe"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, Name)); !os.IsNotExist(err) {
		t.Errorf("still there: %v", err)
	}
}
