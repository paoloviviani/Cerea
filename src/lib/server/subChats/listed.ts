/**
 * A sub-chat (a chat with a parent, ADR 0174) is in no list, search or count of chats. Every such
 * read says so with what is here; see `docs/dev/sub-chats.md`.
 */
import type { Filter } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { Conversation } from "#lib/types/Conversation.ts";

/** For a read that fetches documents anyway. */
// `null` matches a missing field; the driver's types have no way to say so.
export const NOT_SUB_CHAT = { parentConversationId: null as unknown as undefined };

/**
 * For rows already read. A read answered from an index alone must project the field and use this:
 * `NOT_SUB_CHAT` would make it fetch every document, messages and all.
 */
export const isListedChat = (row: Pick<Conversation, "parentConversationId">): boolean =>
	!row.parentConversationId;

/**
 * How many chats match, sub-chats left out. By subtraction: the count stays answered from an index,
 * and the second one only reads the sub-chats.
 */
export async function countListedChats(filter: Filter<Conversation>): Promise<number> {
	const [all, subChats] = await Promise.all([
		collections.conversations.countDocuments(filter),
		collections.conversations.countDocuments({
			$and: [filter, { parentConversationId: { $exists: true } }],
		}),
	]);
	return all - subChats;
}
