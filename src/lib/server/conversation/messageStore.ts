/**
 * How messages get into a conversation document. Several writers share one conversation (two
 * tabs, a resumed turn, a delete, background notes), so none of them writes the `messages` array
 * it read earlier: each write here is one atomic update of just what that writer owns.
 * The stored shape is unchanged: messages stay an array inside the conversation.
 * See docs/dev/message-writes.md.
 */
import type { Filter, ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { setStorable } from "#lib/server/conversation/dollarKeys.ts";
import { compressUpdatesForStorage } from "#lib/server/generation/compressUpdates.ts";
import { convertLegacyConversation } from "#lib/utils/tree/convertLegacyConversation.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";

export type AppendResult = "appended" | "id-in-use" | "parent-gone" | "conversation-gone";

/**
 * Stores a turn's new messages and lists each in its parent's `children`, in one update that
 * applies only while none of the ids exists and the parent still does. `messages` are as
 * `addChildren`/`addSibling` built them: a new message whose parent is new too already lists it,
 * so only the parent that was already stored is edited here.
 */
export async function appendTurnMessages(
	conversationId: ObjectId,
	messages: Message[],
	rootMessageId: Message["id"] | undefined
): Promise<AppendResult> {
	const ids = messages.map((message) => message.id);
	const links = new Map<string, string[]>();
	for (const message of messages) {
		const parent = message.ancestors?.at(-1);
		if (!parent || ids.includes(parent)) continue;
		links.set(parent, [...(links.get(parent) ?? []), message.id]);
	}
	// No stored parent: these are the first messages, so there must still be none.
	const first = links.size === 0;

	let stored: unknown = { $ifNull: ["$messages", []] };
	for (const [parentId, childIds] of links) {
		stored = {
			$map: {
				input: stored,
				as: "m",
				in: {
					$cond: [
						{ $eq: ["$$m.id", parentId] },
						{
							$mergeObjects: [
								"$$m",
								{ children: { $concatArrays: [{ $ifNull: ["$$m.children", []] }, childIds] } },
							],
						},
						"$$m",
					],
				},
			},
		};
	}

	const now = new Date();
	const result = await collections.conversations.updateOne(
		{
			_id: conversationId,
			$and: [
				{ "messages.id": { $nin: ids } },
				...[...links.keys()].map((parentId) => ({ "messages.id": parentId })),
			],
			...(first ? { messages: { $size: 0 } } : {}),
		},
		[
			{
				$set: {
					// `$literal`: a message's own text must never be read as an expression.
					messages: { $concatArrays: [stored, { $literal: messages }] },
					...(first && rootMessageId ? { rootMessageId: { $literal: rootMessageId } } : {}),
					updatedAt: now,
					// A user message (or a retry) was just sent.
					lastActivityAt: now,
				},
			},
			// Talking in an archived chat brings it back.
			{ $unset: "archivedAt" },
		]
	);
	if (result.matchedCount > 0) {
		// Its sub-chats come back from the archive with it.
		await collections.conversations.updateMany(
			{ parentConversationId: conversationId, archivedAt: { $type: "date" } },
			{ $unset: { archivedAt: "" } }
		);
		return "appended";
	}

	const current = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { "messages.id": 1 } }
	);
	if (!current) return "conversation-gone";
	return current.messages.some((message) => ids.includes(message.id)) ? "id-in-use" : "parent-gone";
}

/**
 * Marks a parked answer as running again under `generationId`: the send that answers a prompt
 * creates no message. `scheduled` says whether a scheduled run resumes it, which a later resume
 * by the sweeper reads: a browser that continues the answer clears the mark. `clientAbilities`
 * and `timezone` are those of the client that answered, which runs what the turn does next.
 * False when the
 * message or its conversation is gone.
 */
export async function startResumedTurn(
	conversationId: ObjectId,
	messageId: Message["id"],
	generationId: string,
	{
		scheduled,
		clientAbilities,
		timezone,
	}: { scheduled: boolean; clientAbilities?: string[]; timezone?: string }
): Promise<boolean> {
	const now = new Date();
	const result = await collections.conversations.updateOne(
		{ _id: conversationId, "messages.id": messageId },
		{
			$set: {
				"messages.$.generationId": generationId,
				...(scheduled ? { "messages.$.scheduledTurn": true } : {}),
				...(clientAbilities ? { "messages.$.clientAbilities": clientAbilities } : {}),
				...(timezone ? { "messages.$.timezone": timezone } : {}),
				updatedAt: now,
				lastActivityAt: now,
			},
			$unset: {
				archivedAt: "",
				...(scheduled ? {} : { "messages.$.scheduledTurn": "" }),
				...(clientAbilities ? {} : { "messages.$.clientAbilities": "" }),
				...(timezone ? {} : { "messages.$.timezone": "" }),
			},
		}
	);
	return result.matchedCount > 0;
}

/**
 * The fields of its answer a running turn writes. Everything else on a message is someone
 * else's: `children` grows with later sends, `score` is the user's rating, and `generationId` is
 * set when the run starts.
 */
const TURN_FIELDS = [
	"content",
	"reasoning",
	"files",
	"routerMetadata",
	"stats",
	"interrupted",
	"madeWay",
	"unseenLinks",
	"updates",
	"materializedSeq",
	"updatedAt",
] as const satisfies readonly (keyof Message)[];

/**
 * Writes a turn's answer, by id. A field the turn never held is left as stored (a flag or a
 * figure another writer added); one it holds as `undefined` is removed. False when the message
 * or its conversation was deleted: nothing is recreated.
 *
 * The values are read before the first await, so a `materializedSeq` stamped just before the
 * call describes exactly the content stored with it.
 *
 * `unread` marks the chat unread in the same write: nobody can read the answer before the mark,
 * so opening the chat, or having it open, always clears it.
 */
export async function saveTurnMessage(
	conversationId: ObjectId,
	message: Message,
	{ turnEnded = false, unread = false }: { turnEnded?: boolean; unread?: boolean } = {}
): Promise<boolean> {
	const set: Record<string, unknown> = { updatedAt: new Date() };
	const unset: Record<string, ""> = {};
	for (const field of TURN_FIELDS) {
		if (!(field in message)) continue;
		const value = field === "updates" ? compressUpdatesForStorage(message.updates) : message[field];
		if (value === undefined) unset[`messages.$.${field}`] = "";
		else set[`messages.$.${field}`] = value;
	}
	// Only the save that closes a turn moves the conversation up the user's list.
	if (turnEnded) set.lastActivityAt = new Date();
	if (unread) set.scheduledUnread = true;

	const result = await setStorable(set, (fields) =>
		collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": message.id },
			{ $set: fields, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) }
		)
	);
	return result.matchedCount > 0;
}

/**
 * Stores a compaction summary on the last message it covers, by id. False when the message or its
 * conversation was deleted. Not one of TURN_FIELDS: a turn saving its own answer leaves it alone.
 */
export async function saveCompaction(
	conversationId: ObjectId,
	messageId: Message["id"],
	compaction: NonNullable<Message["compaction"]>
): Promise<boolean> {
	const result = await collections.conversations.updateOne(
		{ _id: conversationId, "messages.id": messageId },
		{ $set: { "messages.$.compaction": compaction, updatedAt: new Date() } }
	);
	return result.matchedCount > 0;
}

/**
 * Removes a message and everything under it, and its id from its parent's `children`, in one
 * update, so a send that lands at the same time is kept.
 */
export async function deleteMessageSubtree(
	conversationId: ObjectId,
	messageId: Message["id"],
	/** Delete only while the conversation also matches this: checked in the same write. */
	only: Filter<Conversation> = {}
): Promise<boolean> {
	const result = await collections.conversations.updateOne(
		{ _id: conversationId, "messages.id": messageId, ...only },
		[
			{
				$set: {
					messages: {
						$map: {
							input: {
								$filter: {
									input: "$messages",
									as: "m",
									cond: {
										$and: [
											{ $ne: ["$$m.id", messageId] },
											{ $isArray: ["$$m.ancestors"] },
											{ $not: [{ $in: [messageId, { $ifNull: ["$$m.ancestors", []] }] }] },
										],
									},
								},
							},
							as: "m",
							in: {
								$cond: [
									{ $isArray: ["$$m.children"] },
									{
										$mergeObjects: [
											"$$m",
											{
												children: {
													$filter: {
														input: "$$m.children",
														as: "c",
														cond: { $ne: ["$$c", messageId] },
													},
												},
											},
										],
									},
									"$$m",
								],
							},
						},
					},
				},
			},
		]
	);
	return result.modifiedCount > 0;
}

/**
 * Gives a conversation stored in the older, linear format its tree. Conditional on it still
 * having none, so of two requests converting at once one wins and the other changes nothing
 * (each would mint its own root id). The caller reads the conversation again afterwards.
 */
export async function storeAsTree(conversationId: ObjectId): Promise<boolean> {
	const conversation = await collections.conversations.findOne({ _id: conversationId });
	if (!conversation || conversation.rootMessageId) return true;
	const { messages, rootMessageId } = convertLegacyConversation(conversation);
	// An empty conversation has nothing to convert: its first message becomes the root.
	if (!rootMessageId) return true;
	const result = await collections.conversations.updateOne(
		// `null` matches a missing field too.
		{ _id: conversationId, rootMessageId: { $in: [null, ""] } } as never,
		{ $set: { messages, rootMessageId } }
	);
	return result.acknowledged;
}
