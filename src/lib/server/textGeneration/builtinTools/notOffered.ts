import { AGENT_SESSION_TOOL_NAMES } from "./agentSessionTools";
import { TASK_TOOL_NAMES } from "./backgroundTaskTools";
import { CONVERT_DOCUMENT_TOOL_NAME } from "./convertDocumentTool";
import { DELEGATE_TOOL_NAME, RESEARCH_TOOL_NAME } from "./delegateTool";
import { DOC_EXTRACT_TOOL_NAME } from "./docExtractTool";
import { EXECUTE_CODE_TOOL_NAME } from "./executeCodeTool";
import { WEB_FETCH_TOOL_NAME } from "./fetchUrlUtils";
import { GENERATE_IMAGE_TOOL_NAME } from "./generateImageTool";
import { HELPERS_TOOL_NAME } from "./helpersTool";
import { WEB_SEARCH_TOOL_NAME } from "./gatewaySearchTool";
import {
	LIST_KNOWLEDGE_FILES_TOOL_NAME,
	REPLACE_KNOWLEDGE_FILE_TOOL_NAME,
} from "./knowledgeFilesTool";
import { LOAD_TOOLS_TOOL_NAME } from "./loadToolsTool";
import {
	FORGET_FOR_PROJECT_TOOL_NAME,
	FORGET_TOOL_NAME,
	REMEMBER_FOR_PROJECT_TOOL_NAME,
	REMEMBER_TOOL_NAME,
} from "./memoryTool";
import { PLAN_TOOL_NAME } from "./planTool";
import { SCHEDULE_TOOL_NAME } from "./scheduleTool";
import { THIS_SCHEDULE_TOOL_NAME } from "./thisScheduleTool";
import { SEARCH_KNOWLEDGE_TOOL_NAME, SEARCH_PAST_CHATS_TOOL_NAME } from "./searchToolDefinitions";
import {
	ADD_KNOWLEDGE_FILE_TOOL_NAME,
	BROWSE_TOOL_NAME,
	DOC_READ_TOOL_NAME,
	LOOK_DOC_TOOL_NAME,
} from "./toolNames";
import { TRANSCRIBE_TOOL_NAME } from "./transcribeTool";
import { VIEW_IMAGE_TOOL_NAME } from "./viewImageTool";
import { WEB_FETCH_STRUCTURED_TOOL_NAME } from "./webFetchStructuredTool";
import { ARTIFACT_TOOL_NAME } from "./artifactTool";
import {
	DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
	DOC_CREATE_TOOL_NAME,
	DOC_EDIT_TOOL_NAME,
	DOC_OUTLINE_TOOL_NAME,
} from "./documentTools";

/** Every builtin the app can offer a turn, whether or not this turn does. */
export const KNOWN_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
	...AGENT_SESSION_TOOL_NAMES,
	...TASK_TOOL_NAMES,
	BROWSE_TOOL_NAME,
	CONVERT_DOCUMENT_TOOL_NAME,
	DELEGATE_TOOL_NAME,
	RESEARCH_TOOL_NAME,
	HELPERS_TOOL_NAME,
	DOC_EXTRACT_TOOL_NAME,
	EXECUTE_CODE_TOOL_NAME,
	WEB_FETCH_TOOL_NAME,
	WEB_FETCH_STRUCTURED_TOOL_NAME,
	GENERATE_IMAGE_TOOL_NAME,
	WEB_SEARCH_TOOL_NAME,
	LIST_KNOWLEDGE_FILES_TOOL_NAME,
	REPLACE_KNOWLEDGE_FILE_TOOL_NAME,
	ADD_KNOWLEDGE_FILE_TOOL_NAME,
	LOAD_TOOLS_TOOL_NAME,
	REMEMBER_TOOL_NAME,
	FORGET_TOOL_NAME,
	REMEMBER_FOR_PROJECT_TOOL_NAME,
	FORGET_FOR_PROJECT_TOOL_NAME,
	PLAN_TOOL_NAME,
	SCHEDULE_TOOL_NAME,
	THIS_SCHEDULE_TOOL_NAME,
	SEARCH_PAST_CHATS_TOOL_NAME,
	SEARCH_KNOWLEDGE_TOOL_NAME,
	DOC_READ_TOOL_NAME,
	LOOK_DOC_TOOL_NAME,
	DOC_OUTLINE_TOOL_NAME,
	DOC_EDIT_TOOL_NAME,
	DOC_CREATE_TOOL_NAME,
	DOC_CREATE_FROM_TEMPLATE_TOOL_NAME,
	TRANSCRIBE_TOOL_NAME,
	VIEW_IMAGE_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
]);

/**
 * What to tell the model about a call to a known builtin this turn does not offer: not "unknown"
 * (it used the tool earlier, or its training knows it), but unavailable here, and why when known.
 * `reasons` maps a tool name to a why; names with none get the plain statement.
 */
export function notOfferedNotes(
	offered: ReadonlySet<string>,
	reasons: Readonly<Record<string, string>> = {}
): Record<string, string> {
	const notes: Record<string, string> = {};
	for (const name of KNOWN_BUILTIN_TOOL_NAMES) {
		if (offered.has(name)) continue;
		const why = reasons[name];
		notes[name] =
			`${name} is not available in this chat right now${why ? ` (${why})` : ""}. ` +
			"Do not call it again this turn: carry on without it, or tell the user it is unavailable.";
	}
	return notes;
}
