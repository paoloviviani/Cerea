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

// vibeToolsSkill is the SKILL.md. The description does the work: it is in every request.
// The user never calls it, so it is not offered as a command.
const vibeToolsSkill = `---
name: ` + vibeToolsSkillName + `
description: What you can do in Cerea, the app the user reads this conversation in, with the tool functions of the mcp_galopin group. Load it when the user asks for an artifact, or asks you to show, send, share, attach or preview a file; when you have finished a document, page, picture, table or report they asked for (Word, Excel and PDF included), to show it to them; and to ask the user to choose, to start, read or message other agent sessions, to schedule work, to use the user's connectors, or to read a document or a recording as text.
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
