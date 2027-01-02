import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { deliver, type WaitingSender } from "#lib/server/generation/waitingMessages.ts";

/**
 * A run of this chat ended. What the user sent meanwhile goes first; then the chat is picked up if
 * that was waiting for the reply to end (`code/chatWake.ts`); then, for a sub-chat, its work is
 * ended if nothing is left (`subChats/settle.ts`). Never throws.
 */
export async function afterRun(
	conversationId: ObjectId,
	replyId: string,
	sender?: WaitingSender
): Promise<void> {
	await deliver(conversationId, sender);
	try {
		// Loaded when used: a wake runs its turn through the pipeline, which calls this.
		const { wakeAfterReply } = await import("#lib/server/code/chatWake.ts");
		await wakeAfterReply(conversationId, replyId);
	} catch (err) {
		logger.warn({ err: String(err) }, "chat_wake_after_reply_failed");
	}
	try {
		const { settleSubChat } = await import("#lib/server/subChats/settle.ts");
		await settleSubChat(conversationId);
	} catch (err) {
		logger.warn({ err: String(err) }, "sub_chat_settle_failed");
	}
}
