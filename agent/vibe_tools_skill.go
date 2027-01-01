package main

// The skill that tells a Vibe agent what galopin's tools are for.
//
// Vibe 3.2.9 does not put MCP tools in the model's request. The prompt names their group,
// "mcp_galopin", and nothing else about it: neither the tools, nor their descriptions, nor
// the server's instructions. The model has to think of searching for a tool it does not
// know exists. What the prompt does list, by name and description, are the skills. So
// galopin puts one in its own Vibe home, for the whole group. Vibe's system prompt is
// left as it is, and the user's own skills folders are not touched.

import (
	"os"
	"path/filepath"
)

// vibeToolsSkillName is the skill's name; one of the user's own with the same name wins
// (withVibeSkills lists their folders first).
const vibeToolsSkillName = "cerea-tools"

// vibeToolsSkill is the SKILL.md. The description does the work: it is in every
// request, and it holds the whole call to show a file, because a model that has just made
// one seldom stops to load a skill.
// The user never calls it, so it is not offered as a command.
const vibeToolsSkill = `---
name: ` + vibeToolsSkillName + `
description: How to show the user a file, which they may call sending an artifact. Do it as the last step whenever you finish a page, document, picture, table or report they asked for (HTML, Word, Excel, PDF and the like), before you tell them it is ready, and whenever they ask for an artifact or ask you to show, send, share or attach a file. Call await tools.mcp_galopin.show_user({ path }) in run_typescript; nothing else is needed. Not for code you wrote or edited, unless they ask. Load this skill for what else the mcp_galopin group does in Cerea, the app the user reads this in, such as asking the user to choose, other agent sessions, scheduled work, their connectors, and reading a document or a recording as text.
user-invocable: false
---
These functions are in the ` + "`mcp_galopin`" + ` group. Call them from ` + "`run_typescript`" + `, as ` + "`tools.mcp_galopin.<function>`" + `. Before the first use of one, read its arguments with ` + "`search_tool_functions`" + `, mode "details", for example for "mcp_galopin.show_user".

- Show a file: ` + "`show_user({ path, title })`" + `. The file opens beside the conversation and stays under Artifacts. This is what the user means by an artifact, and how you send or share a file with them. Show a document, page, picture, table or report they asked you to make once it is finished, and again after you change it. Do not show code you write, or files you only edited or used on the way, unless they ask.
- Ask the user: ` + "`ask_user`" + ` shows a question with options and waits for the answer.
- Other agent sessions: ` + "`session_spawn`, `session_committee`, `session_send`, `session_read`, `session_list`, `session_profiles`, `session_cleanup`" + `.
- Scheduled work: ` + "`schedule_create`, `schedule_list`, `schedule_update`, `schedule_delete`, `schedule_again`" + `.
- The user's connectors (their mail, files and other services): ` + "`connector_list`" + `, then ` + "`connector_call`" + `.
- Text from a document or a recording: ` + "`extract_document`, `transcribe`" + `.
`

// writeVibeToolsSkill writes the skill into galopin's Vibe home, or removes it on a
// computer whose agents get no galopin tools.
func writeVibeToolsSkill(home string, tools bool) error {
	dir := filepath.Join(home, "skills", vibeToolsSkillName)
	if !tools {
		return os.RemoveAll(dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, "SKILL.md"), []byte(vibeToolsSkill), 0o600)
}
