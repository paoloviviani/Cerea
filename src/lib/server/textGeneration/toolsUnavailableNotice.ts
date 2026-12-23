import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

const CANNOT =
	"In this answer you cannot start, prompt, read or stop sessions, call connectors, or look up anything outside this conversation.";
const NO_CLAIMS =
	"Do not say you are doing or have just done any of that, and do not report a result or a failure you have not seen; what earlier answers report still stands.";
const STILL_WORKS =
	"Anything the instructions above say works without a tool, such as Python code blocks that run by themselves, still works.";
const HIDDEN_CALLS =
	"Tools did run earlier in this conversation, and their calls and results are not all shown to you here: if asked about one you cannot see, say you cannot see its result, not that it did not happen.";

/** Tools are off for the model this turn. */
export const TOOLS_OFF_NOTE = `Note from the app about this answer: you have no tools to call. ${CANNOT} ${NO_CLAIMS} ${STILL_WORKS} If the request does need a tool, say plainly that this model cannot use tools here, and that the user can pick a model that supports tools (or switch tools back on for this model, if they switched them off).`;

/** The model takes tools, but this answer is generated without them (the tool flow failed or had nothing to offer). */
export const TOOLS_UNAVAILABLE_NOTE = `Note from the app about this answer: no tools can be called for it, whatever the instructions above say about tools. ${CANNOT} ${NO_CLAIMS} If the request needs a tool, say plainly that tools are not available for this answer and that the user can try again.`;

/**
 * What to tell the model about a generation that has no tools, so it does not carry on as if it
 * could still make calls. For the model only; never stored.
 */
export function toolsUnavailableNote(input: {
	/** Whether tools are on for the model this turn. */
	toolsEnabled: boolean;
	/** The messages of the branch being answered, the one being continued included. */
	messages: Array<Pick<Message, "updates">>;
}): string {
	const usedTools = input.messages.some((message) =>
		message.updates?.some(
			(update) =>
				update.type === MessageUpdateType.Tool && update.subtype === MessageToolUpdateType.Call
		)
	);
	const note = input.toolsEnabled ? TOOLS_UNAVAILABLE_NOTE : TOOLS_OFF_NOTE;
	return usedTools ? `${note} ${HIDDEN_CALLS}` : note;
}
