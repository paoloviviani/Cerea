/**
 * Moving a conversation into, between and out of projects.
 *
 * One operation, `moveConversationToProject`, behind `PATCH
 * /api/v2/conversations/[id]` (`{ projectId: string | null }`). The project
 * page's "Remove from project" (`DELETE .../projects/[id]/conversations/[cid]`)
 * calls `detachConversation` here, so the two cannot drift.
 *
 * Rules:
 * - into a project, or between projects: the caller must be the conversation's
 *   author and have access to the target project (`requireProjectAccess`);
 * - out: the author, or the owner of the project the chat is in (who may tidy
 *   a shared workspace; the chat then lands in its author's own list);
 * - leaving a project always drops the transcript from its memory
 *   (`deleteDerived`); entering one indexes the whole existing thread the way
 *   a finished turn would (`indexConversation` is whole-thread and idempotent by
 *   handle, so there is nothing to backfill per message). Indexing is not
 *   awaited: an embedding call is not worth a slow menu click, and the function
 *   logs its own failures.
 * - sub-chats follow their parent, and cannot be moved on their own;
 * - project instructions, documents and memory are read from `projectId` on
 *   every turn, so they apply from the next message and history is untouched.
 */

import { keysOfUser, ownerMatch } from "#lib/server/identity/personKey.ts";
import { isKeyOfUser } from "#lib/server/identity/personKey.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ringChatsOfRow } from "#lib/server/bus/channels.ts";
import { deleteDerived } from "#lib/server/knowledge/deleteDerived.ts";
import { indexConversation, requireProjectAccess } from "#lib/server/projects.ts";
import { isListedChat, NOT_SUB_CHAT } from "#lib/server/subChats/listed.ts";
import { updateSubChats } from "#lib/server/subChats/family.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Project } from "#lib/types/Project.ts";
import type { User } from "#lib/types/User.ts";

/** Clear `projectId` and drop the transcript from the project's memory. */
export async function detachConversation(conversationId: Conversation["_id"]): Promise<void> {
	const row = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { userId: 1, sessionId: 1 } }
	);
	await collections.conversations.updateOne({ _id: conversationId }, { $unset: { projectId: "" } });
	if (row) {
		await updateSubChats(row, { $unset: { projectId: "" } });
		ringChatsOfRow(row);
	}
	await deleteDerived({ conversationId }).catch((err) =>
		logger.warn({ err, conversationId }, "project_detach_transcript_cleanup_failed")
	);
}

/** The user's own chats in a project. Archived chats are in no project; one moved in by hand stays out of sight. */
export function ownProjectChats(projectId: ObjectId, user: User) {
	return { projectId, userId: ownerMatch(keysOfUser(user)), archivedAt: null, ...NOT_SUB_CHAT };
}

/**
 * "Remove from project": the chat's author, or the project's owner, who may tidy a shared
 * workspace. The caller has checked that the user can see the project.
 */
export async function removeFromProject(
	{ project, owned, user }: { project: Project; owned: boolean; user: User },
	conversationId: string | undefined
): Promise<void> {
	if (!conversationId || !ObjectId.isValid(conversationId)) {
		error(404, "No such conversation in this project.");
	}
	const conversation = await collections.conversations.findOne(
		{ _id: new ObjectId(conversationId), projectId: project._id },
		{ projection: { userId: 1, parentConversationId: 1 } }
	);
	if (!conversation || !isListedChat(conversation)) {
		error(404, "No such conversation in this project.");
	}
	if (!isKeyOfUser(conversation.userId, user) && !owned) {
		error(403, "Only the person who started a chat, or the project's owner, can remove it.");
	}
	await detachConversation(conversation._id);
}

export interface MoveResult {
	/** The project the chat is in now, or null. */
	projectId: string | null;
	/** Its name, for a confirmation. */
	projectName: string | null;
}

export async function moveConversationToProject(options: {
	locals: App.Locals;
	conversationId: string;
	/** A project id, or null to take it out of its project. */
	projectId: string | null;
}): Promise<MoveResult> {
	const { locals, conversationId, projectId } = options;
	if (!locals.user) error(401, "Login required");
	if (!ObjectId.isValid(conversationId)) error(400, "Invalid conversation ID");
	if (projectId !== null && (typeof projectId !== "string" || !ObjectId.isValid(projectId))) {
		error(400, "projectId must be a project id or null");
	}
	const conversation = await collections.conversations.findOne({
		_id: new ObjectId(conversationId),
	});
	if (!conversation) error(404, "Conversation not found");
	if (!isListedChat(conversation)) {
		// Said only to its author: to anyone else it looks like a missing chat.
		if (!isKeyOfUser(conversation.userId, locals.user)) error(404, "Conversation not found");
		error(400, "A sub-chat moves with the chat that started it.");
	}
	const theirs = isKeyOfUser(conversation.userId, locals.user);
	const current = conversation.projectId;

	if (projectId === null) {
		if (!current) return { projectId: null, projectName: null };
		if (!theirs) {
			const owned = await collections.projects.countDocuments(
				{ _id: current, userId: ownerMatch(keysOfUser(locals.user)) },
				{ limit: 1 }
			);
			if (owned === 0) error(404, "Conversation not found");
		}
		await detachConversation(conversation._id);
		return { projectId: null, projectName: null };
	}

	// Moving in is the author's alone; someone else's chat looks like a missing one.
	if (!theirs) error(404, "Conversation not found");
	const { project } = await requireProjectAccess(locals, projectId);
	if (current?.equals(project._id)) {
		return { projectId: project._id.toString(), projectName: project.name };
	}

	// A chat moved into a project is no longer archived: archived chats are in no project.
	await collections.conversations.updateOne(
		{ _id: conversation._id },
		{ $set: { projectId: project._id }, $unset: { archivedAt: "" } }
	);
	await updateSubChats(conversation, {
		$set: { projectId: project._id },
		$unset: { archivedAt: "" },
	});
	ringChatsOfRow(conversation);
	if (current) {
		await deleteDerived({ conversationId: conversation._id }).catch((err) =>
			logger.warn(
				{ err, conversationId: conversation._id },
				"project_move_transcript_cleanup_failed"
			)
		);
	}
	const moved = { ...conversation, projectId: project._id };
	void indexConversation({
		project,
		conversation: moved,
		token: locals.token,
		locals,
	}).catch((err) => logger.warn({ err }, "project_memory_index_failed: unexpected rejection"));
	return { projectId: project._id.toString(), projectName: project.name };
}
