/**
 * What both the web's routes and `/api/v3` do with one conversation. Refusals are `error()`s,
 * which each route answers in its own shape. Every function that takes `locals` acts only on the
 * caller's own conversations.
 */
import { authCondition } from "#lib/server/auth.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { deletingChats, type DeletingChats } from "#lib/server/code/sessionRemovals.ts";
import { isListedChat } from "#lib/server/subChats/listed.ts";
import { deleteSubChatRows, removeLateSubChats, subChatIds } from "#lib/server/subChats/remove.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { logger } from "#lib/server/logger.ts";
import { projectAccess, viewerPrincipals } from "#lib/server/projects.ts";
import { turnGatewayCost } from "#lib/server/turnCost.ts";
import { storeSettledCost, turnGatewayToken } from "#lib/server/turnCostSettle.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import { deleteMessageSubtree, storeAsTree } from "./messageStore.ts";
import { dropOrphanedWaitingMessages } from "#lib/server/generation/waitingMessages.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";

/** Opening a conversation a scheduled run answered in reads it. Signed-in users only. */
export async function markConversationRead(locals: App.Locals, id: ObjectId | string) {
	if (!locals.user) return;
	await collections.conversations
		.updateOne(
			{ _id: new ObjectId(id), ...ownerCondition(locals) },
			{ $unset: { scheduledUnread: "" } }
		)
		.catch(() => undefined);
}

/**
 * The project's name and defaults, for a chat of one. Only a project this user can still read
 * yields them: a chat whose project is gone, or whose share was withdrawn, has neither.
 */
export async function projectOfChat(
	locals: App.Locals,
	projectId: ObjectId | string | undefined
): Promise<{ projectName?: string; projectDefaults?: { defaultWebSearch?: boolean } }> {
	try {
		if (!projectId || !locals.user) return {};
		const found = await collections.projects.findOne(
			{ _id: new ObjectId(projectId) },
			{ projection: { name: 1, defaultWebSearch: 1, userId: 1 } }
		);
		// The owner needs no group lookup; anyone else is checked against the shares.
		const access = !found
			? null
			: isKeyOfUser(found.userId, locals.user)
				? { project: found }
				: await projectAccess(
						projectId.toString(),
						locals.user._id,
						await viewerPrincipals(locals.user, locals.token)
					);
		if (!access) return {};
		const { project } = access;
		return {
			projectDefaults: {
				...(typeof project.defaultWebSearch === "boolean"
					? { defaultWebSearch: project.defaultWebSearch }
					: {}),
			},
			...(project.name ? { projectName: project.name } : {}),
		};
	} catch {
		// No defaults is a valid answer; the chat falls back to app defaults.
		return {};
	}
}

/** Its sub-chats go with it. False when there is no such conversation of the caller's. */
export async function deleteConversation(
	locals: App.Locals,
	id: ObjectId,
	sessions: DeletingChats = {}
): Promise<boolean> {
	const where = { _id: id, ...ownerCondition(locals) };
	// Checked first: another's chat must queue nothing.
	const chat = await collections.conversations.findOne(where, {
		projection: { userId: 1, sessionId: 1 },
	});
	if (!chat) return false;
	const subChats = await subChatIds([chat]);
	let gone: ObjectId[] = [];
	const res = await deletingChats(locals, [id, ...subChats], sessions, async () => {
		// Sub-chats first: a failure between the two leaves no chat without its parent.
		gone = await deleteSubChatRows([chat], subChats);
		return collections.conversations.deleteOne(where);
	}).catch(async (err) => {
		// The sub-chats already removed take their stored things with them all the same.
		if (gone.length) {
			await deleteConversationStorage(gone).catch((cleanup) =>
				logger.error({ err: cleanup }, "failed to clean up after a chat that was not deleted")
			);
		}
		throw err;
	});
	if (res.deletedCount === 0) return false;
	await deleteConversationStorage([id, ...gone]);
	await removeLateSubChats(locals, [chat], sessions);
	ringChats(locals);
	return true;
}

/**
 * Every conversation of the caller's, project chats and sub-chats included: "delete all" that left some behind,
 * attachments and indexed transcripts with them, would not mean what it says. The web's dialog
 * says so (`DeleteAllConversationsModal`). Returns how many chats went, sub-chats not counted.
 */
export async function deleteAllConversations(
	locals: App.Locals,
	sessions: DeletingChats = {}
): Promise<number> {
	const filter = { ...ownerCondition(locals) };
	const ids = await collections.conversations
		.find(filter)
		.project<Pick<Conversation, "_id" | "parentConversationId" | "userId" | "sessionId">>({
			_id: 1,
			parentConversationId: 1,
			userId: 1,
			sessionId: 1,
		})
		.toArray();
	const chatIds = ids.map((c) => new ObjectId(c._id));
	const res = await deletingChats(locals, chatIds, sessions, () =>
		collections.conversations.deleteMany(filter)
	);
	await deleteConversationStorage(ids.map((c) => c._id));
	// A sub-chat started while the delete ran.
	await removeLateSubChats(locals, ids.filter(isListedChat), sessions);
	ringChats(locals);
	// Another delete running alongside may have taken some of these first.
	return Math.max(0, res.deletedCount - ids.filter((row) => !isListedChat(row)).length);
}

/** Write the title again. A title the user typed is never replaced. */
export async function regenerateChatTitle(locals: App.Locals, id: ObjectId): Promise<string> {
	const conv = await collections.conversations.findOne({ _id: id, ...ownerCondition(locals) });
	if (!conv) error(404, "Conversation not found");

	// Loaded here: they bring the model list, which deleting a message has no use for.
	const { regenerateTitle } = await import("#lib/server/textGeneration/title.ts");
	const { saveGeneratedTitle } = await import("#lib/server/conversationSettings.ts");
	const { findSettings } = await import("#lib/server/settingsStore.ts");
	// Billed to the group the user chose, as a turn is.
	locals.billingOrganization = (await findSettings(authCondition(locals)))?.billingOrganization;
	const result = await regenerateTitle(conv, locals);
	if (!result.ok) {
		if (result.reason === "user-title") error(409, "You named this chat yourself.");
		if (result.reason === "no-messages") error(409, "There is nothing to title yet.");
		error(503, "A title could not be written. Try again.");
	}

	const saved = await saveGeneratedTitle(conv._id, {
		title: result.title,
		titleSource: "model",
		titleAttempts: conv.titleAttempts,
	});
	// Nothing matched: a rename landed while the model was working, and it is final.
	if (saved.matchedCount === 0) error(409, "You named this chat yourself.");
	ringChats(locals);
	return result.title;
}

/** Delete a message and what follows it, in a conversation already checked to be the caller's. */
export async function deleteChatMessage(
	conversation: Pick<Conversation, "_id" | "messages" | "projectId">,
	messageId: string
): Promise<void> {
	if (!conversation.messages.some((m) => m.id === messageId)) error(404, "Message not found");

	// Stored as a tree first: the delete works on the stored messages, not on this read.
	const convId = new ObjectId(conversation._id);
	await storeAsTree(convId);
	if (!(await deleteMessageSubtree(convId, messageId))) {
		error(500, "Deleting message failed");
	}
	await dropOrphanedWaitingMessages(convId);

	// The project's memory base holds the whole-thread transcript, now stale:
	// drop it so a later search cannot return the deleted text. The next turn
	// re-indexes the remainder (or clears it, when nothing worth retrieving
	// is left). A branch with no text was never in it, and leaves it alone.
	const hadText = conversation.messages.some(
		(m) =>
			(m.id === messageId || m.ancestors?.includes(messageId)) &&
			(m.from === "user" || m.from === "assistant") &&
			m.content.trim()
	);
	if (hadText && conversation.projectId) {
		const { deleteDerived } = await import("#lib/server/knowledge/deleteDerived.ts");
		await deleteDerived({ conversationId: convId });
	}
}

/** What the gateway charged for an answer, in a conversation already checked to be the caller's. */
export async function messageCost(
	locals: App.Locals,
	conversation: { _id: ObjectId; messages: Message[] },
	messageId: string
): Promise<{ available: boolean; cost?: string | null; currency?: string | null }> {
	const message = conversation.messages.find((m) => m.id === messageId);
	if (!message) error(404, "Message not found");
	if (message.from !== "assistant") error(400, "Only an answer has a cost.");

	// Settled by the gateway already (at the end of the turn, or fetched before): nothing to ask.
	if (message.stats?.cost && message.stats.costSource === "gateway") {
		return {
			available: true,
			cost: message.stats.cost,
			currency: message.stats.costCurrency ?? null,
		};
	}
	// The credential the turn's own requests used: the user's token, or the
	// deployment's key when it does not use personal tokens (the tag names the
	// conversation and the message, so it is unique to the turn either way).
	// A cost the stream reported is provisional (main model only): when the gateway cannot say
	// better, it stands.
	const provisional = message.stats?.cost
		? { available: true, cost: message.stats.cost, currency: message.stats.costCurrency ?? null }
		: undefined;
	const token = turnGatewayToken(locals);
	if (!token) return provisional ?? { available: false };

	const result = await turnGatewayCost(token, messageId, {
		conversationId: conversation._id.toString(),
		scopedTag: message.turnTagVersion === 2,
	});
	if (result.status === "unavailable") return provisional ?? { available: false };
	if (result.status === "pending") return provisional ?? { available: true, cost: null };

	await storeSettledCost(
		{ _id: new ObjectId(conversation._id), ...ownerCondition(locals) },
		messageId,
		result
	);
	return { available: true, cost: result.cost, currency: result.currency };
}
