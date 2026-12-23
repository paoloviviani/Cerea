import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

const CANNOT =
	"you cannot start, prompt, read or stop sessions, call connectors, or look up anything outside this conversation now";
const NO_CLAIMS =
	"Do not say or imply that you did, and do not report a result or a failure you have not seen.";

/** Tools are off for the model this turn. */
export const TOOLS_OFF_NOTE = `You have no tools to call in this turn, even if earlier answers in this conversation used some: ${CANNOT}. ${NO_CLAIMS} If the request needs a tool, say plainly that this model cannot use tools here, and that the user can pick a model that supports tools (or switch tools back on for this model, if they switched them off).`;

/** The model takes tools, but this answer is generated without them, after turns that used some. */
export const TOOLS_UNAVAILABLE_NOTE = `No tools can be called for this answer, although earlier answers in this conversation used some: ${CANNOT}. ${NO_CLAIMS} If the request needs a tool, say plainly that tools are not available for this answer.`;

/**
 * What to tell the model about a generation that has no tools, so it does not carry on from
 * earlier tool calls as if it could still make them. For the model only; never stored.
 */
export function toolsUnavailableNote(input: {
	/** Whether tools are on for the model this turn. */
	toolsEnabled: boolean;
	/** The messages of the branch being answered. */
	messages: Array<Pick<Message, "updates">>;
}): string | undefined {
	if (!input.toolsEnabled) return TOOLS_OFF_NOTE;
	const usedTools = input.messages.some((message) =>
		message.updates?.some(
			(update) =>
				update.type === MessageUpdateType.Tool && update.subtype === MessageToolUpdateType.Call
		)
	);
	return usedTools ? TOOLS_UNAVAILABLE_NOTE : undefined;
}
