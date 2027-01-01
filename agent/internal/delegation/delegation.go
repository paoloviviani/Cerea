// Package delegation is galopin's skills: procedure for the model, shipped
// beside galopin's tools and only ever with them. A skill is a folder
// holding SKILL.md, named as its frontmatter says. The delegation skill is the
// same text for every agent (ADR 0180) and teaches only what the tools, and for
// opencode its own task tool, do today.
package delegation

import (
	_ "embed"
	"os"
	"path/filepath"
	"slices"

	"galopin/internal/fsutil"
)

// Name is the delegation skill's folder and frontmatter name.
const Name = "delegation"

//go:embed SKILL.md
var delegationText []byte

// ToolsName is the folder and frontmatter name of the skill that says what galopin's tools
// are for. Vibe alone needs it. Vibe 3.2.9 does not put MCP tools in the model's request:
// the prompt names their group, "mcp_galopin", and neither the tools, nor their
// descriptions, nor the server's instructions, so the model would have to search for a tool
// it does not know exists. What the prompt does list, by name and description, are the
// skills. So the description does the work, and it holds the whole call to show a file: a
// model that has just made one seldom stops to load a skill.
const ToolsName = "cerea-tools"

//go:embed TOOLS.md
var toolsText []byte

// skill is one of galopin's skills, for the agents named (all, when none is).
type skill struct {
	name   string
	text   []byte
	agents []string
}

var skills = []skill{
	{name: Name, text: delegationText},
	{name: ToolsName, text: toolsText, agents: []string{"vibe"}},
}

func (s skill) isFor(agent string) bool {
	return len(s.agents) == 0 || slices.Contains(s.agents, agent)
}

// Install writes an agent's skills into its skills folder.
func Install(skillsDir, agent string) error {
	for _, s := range skills {
		if !s.isFor(agent) {
			continue
		}
		dir := filepath.Join(skillsDir, s.name)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if err := fsutil.WriteFileAtomic(filepath.Join(dir, "SKILL.md"), s.text, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// Remove takes them out again, for an agent that has not got the tools.
func Remove(skillsDir, agent string) error {
	for _, s := range skills {
		if !s.isFor(agent) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(skillsDir, s.name)); err != nil {
			return err
		}
	}
	return nil
}
