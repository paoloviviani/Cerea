/** Deleting the sub-chats of chats that are being deleted. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { deletingChats, type DeletingChats } from "#lib/server/code/sessionRemovals.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { subChatsOf, type ParentChat } from "./family.ts";

export async function subChatIds(parents: ParentChat[]): Promise<ObjectId[]> {
	if (parents.length === 0) return [];
	const filters = await Promise.all(parents.map(subChatsOf));
	const rows = await collections.conversations
		.find({ $or: filters })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	return rows.map((row) => new ObjectId(row._id));
}

/**
 * Deletes these sub-chats' documents and says which are gone. One kept as its own chat since its id
 * was read stays, so its stored things must too.
 */
export async function deleteSubChatRows(
	parents: ParentChat[],
	ids: ObjectId[]
): Promise<ObjectId[]> {
	if (ids.length === 0) return [];
	await collections.conversations.deleteMany({
		_id: { $in: ids },
		parentConversationId: { $in: parents.map((parent) => parent._id) },
	});
	const stayed = await collections.conversations
		.find({ _id: { $in: ids } })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	const kept = new Set(stayed.map((row) => String(row._id)));
	return ids.filter((id) => !kept.has(String(id)));
}

/**
 * For after the parents are gone: a sub-chat created while they were being deleted. One created
 * later still finds no parent and removes itself (`createSubChat`).
 */
export async function removeLateSubChats(
	locals: App.Locals | undefined,
	parents: ParentChat[],
	sessions: DeletingChats = {}
): Promise<void> {
	const ids = await subChatIds(parents);
	if (ids.length === 0) return;
	let gone: ObjectId[] = [];
	const remove = async () => {
		gone = await deleteSubChatRows(parents, ids);
	};
	// The parents are gone: nothing may refuse any more.
	if (locals) await deletingChats(locals, ids, { agents: sessions.agents }, remove);
	else await remove();
	await deleteConversationStorage(gone);
}
