package opencode

import (
	"fmt"
	"path/filepath"

	"galopin/internal/delegation"
)

// installSkill writes the delegation skill into the tools directory. opencode
// reads skills/<name>/SKILL.md in the directory toolsConfig names, so it is
// written at the same moment as the tools: a machine that opted out (no
// ToolsDir) gets neither.
func (b *Backend) installSkill() error {
	if err := delegation.Install(filepath.Join(b.cfg.ToolsDir, "skills"), "opencode"); err != nil {
		return fmt.Errorf("opencode: writing the delegation skill: %w", err)
	}
	return nil
}
