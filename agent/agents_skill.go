package main

import (
	"path/filepath"

	"galopin/internal/delegation"
)

// skillsDirFor is where an ACP agent galopin runs reads its own skills, under
// galopin's home for it and never a folder of the user's: Vibe's
// VIBE_HOME/skills, and goose's GOOSE_PATH_ROOT/config/skills.
func skillsDirFor(engine, credsPath string) string {
	switch engine {
	case engineVibe:
		return filepath.Join(vibeHomeFor(credsPath), "skills")
	case engineGoose:
		return filepath.Join(gooseRootFor(credsPath), "config", "skills")
	case engineClaude:
		return filepath.Join(claudeHomeFor(credsPath), "skills")
	}
	return ""
}

// delegationSkillFor puts the delegation skill where a running agent reads it,
// or takes it out when the agent has not got the tools, and says whether it is
// there. opencode's is written by its backend with the tools.
func delegationSkillFor(engine, credsPath string, tools bool) bool {
	if engine == engineOpencode {
		return tools
	}
	dir := skillsDirFor(engine, credsPath)
	if dir == "" {
		return false
	}
	if !tools {
		if err := delegation.Remove(dir, engine); err != nil {
			logf("warning: could not remove the delegation skill from %s: %v", agentName(engine), err)
		}
		return false
	}
	if err := delegation.Install(dir, engine); err != nil {
		logf("warning: %s has no delegation skill: %v", agentName(engine), err)
		return false
	}
	return true
}
