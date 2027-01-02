/**
 * Archiving a conversation: hide it from the lists without deleting it.
 *
 * Behind `PATCH /api/v2/conversations/[id]` (`{ archived: boolean }`).
 *
 * - Only the chat's author (`authCondition`: its user, or its anonymous session) may archive or unarchive it, in a shared project
 *   too; anyone else gets 404 (a missing chat and someone else's look alike).
 * - Archiving a project chat takes it out of the project, the way "Remove from
 *   project" does (`detachConversation`: `projectId` cleared, the transcript
 *   dropped from the project's memory). Unarchiving does not put it back: it
 *   returns as a normal chat.
 * - A sub-chat is archived on its own and stays in its parent's project. Archiving or unarchiving
 *   its parent leaves its `archivedAt` alone: it shows only under the parent.
 * - Sending a message in an archived chat unarchives it (the send route).
 * - Schedules that target an archived chat keep running; nothing here touches them.
 */

import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { detachConversation } from "#lib/server/conversationProject.ts";
import { isListedChat } from "#lib/server/subChats/listed.ts";
import { ringChats } from "#lib/server/bus/channels.ts";

export interface ArchiveResult {
	archivedAt: Date | null;
	/** The chat was in a project and has been taken out of it. */
	leftProject: boolean;
}

export async function setConversationArchived(options: {
	locals: App.Locals;
	conversationId: string;
	archived: boolean;
}): Promise<ArchiveResult> {
	const { locals, conversationId, archived } = options;
	if (typeof archived !== "boolean") error(400, "archived must be a boolean");
	if (!ObjectId.isValid(conversationId)) error(400, "Invalid conversation ID");
	const _id = new ObjectId(conversationId);
	const conversation = await collections.conversations.findOne(
		{ _id, ...ownerCondition(locals) },
		{
			projection: { projectId: 1, archivedAt: 1, parentConversationId: 1 },
		}
	);
	if (!conversation) error(404, "Conversation not found");

	if (!archived) {
		await collections.conversations.updateOne({ _id }, { $unset: { archivedAt: "" } });
		ringChats(locals);
		return { archivedAt: null, leftProject: false };
	}

	const archivedAt = conversation.archivedAt ?? new Date();
	await collections.conversations.updateOne({ _id }, { $set: { archivedAt } });
	// A sub-chat stays where its parent is.
	const leftProject = !!conversation.projectId && isListedChat(conversation);
	if (leftProject) await detachConversation(_id);
	ringChats(locals);
	return { archivedAt, leftProject };
}
