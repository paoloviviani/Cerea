---
name: cerea-tools
description: How to show the user a file, which they may call sending an artifact. Do it as the last step whenever you finish a page, document, picture, table or report they asked for (HTML, Word, Excel, PDF and the like), before you tell them it is ready, and whenever they ask for an artifact or ask you to show, send, share or attach a file. Call await tools.mcp_galopin.show_user({ path }) in run_typescript; nothing else is needed. Not for code you wrote or edited, unless they ask. Load this skill for what else the mcp_galopin group does in Cerea, the app the user reads this in, such as asking the user to choose, other agent sessions, scheduled work, their connectors, and reading a document or a recording as text.
user-invocable: false
---

These functions are in the `mcp_galopin` group. Call them from `run_typescript`, as `tools.mcp_galopin.<function>`. Before the first use of any but `show_user`, read its arguments with `search_tool_functions`, mode "details", for example for "mcp_galopin.ask_user".

- Show a file: `show_user({ path, title })`. The file opens beside the conversation and stays under Artifacts. This is what the user means by an artifact, and how you send or share a file with them. Show a document, page, picture, table or report they asked you to make once it is finished, and again after you change it. Do not show code you write, or files you only edited or used on the way, unless they ask.
- Ask the user: `ask_user` shows a question with options and waits for the answer.
- Other agent sessions: `session_spawn`, `session_committee`, `session_send`, `session_read`, `session_list`, `session_profiles`, `session_cleanup`.
- Scheduled work: `schedule_create`, `schedule_list`, `schedule_update`, `schedule_delete`, `schedule_again`.
- The user's connectors (their mail, files and other services): `connector_list`, then `connector_call`.
- Text from a document or a recording: `extract_document`, `transcribe`.
