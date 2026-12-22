import { conversationOwnerFilter, resolveConversationModel } from "#lib/server/customModels.ts";
import { logger } from "#lib/server/logger.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { findSettings } from "#lib/server/settingsStore.ts";

/**
 * The two prompts a person writes themselves, for one chat turn: their global
 * system prompt and, when the conversation is on a custom model, that model's.
 * Never fails a turn: like memory and project context, a store that cannot be
 * read is a reason for a turn without them, not for no turn.
 */
export async function userPromptsFor(
	conv: Pick<Conversation, "model" | "userId" | "sessionId">
): Promise<{
	globalPrompt?: string;
	customModelPrompt?: string;
	locationMode?: string;
	locationPlace?: string;
}> {
	const owner = await conversationOwnerFilter(conv);
	if (!owner) return {};
	try {
		const [settings, resolved] = await Promise.all([
			findSettings(conv.userId ? { userId: conv.userId } : { sessionId: conv.sessionId }, {
				projection: { globalSystemPrompt: 1, locationMode: 1, locationPlace: 1 },
			}),
			resolveConversationModel(conv.model, owner),
		]);
		return {
			globalPrompt: settings?.globalSystemPrompt,
			customModelPrompt: resolved?.custom?.systemPrompt,
			locationMode: settings?.locationMode,
			locationPlace: settings?.locationPlace,
		};
	} catch (err) {
		logger.warn(
			{ err: String(err) },
			"[custom-models] user prompts failed; continuing without them"
		);
		return {};
	}
}
