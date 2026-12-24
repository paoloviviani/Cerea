/**
 * Archiving and deleting a sub-agent from In this chat. The list and the cards come from the
 * chat's messages, which stay as they were, so the owner's choice is marked on the conversation;
 * deleting also removes the stored transcript. Its writer never upserts, so a deleted transcript
 * does not come back.
 */

import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isTurnAlive } from "#lib/server/generation/turnLog.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/** The caller's own chat holding this sub-agent's card, or a 404. */
async function ownSubAgent(
	locals: App.Locals,
	conversationId: string,
	uuid: string
): Promise<{ _id: ObjectId; deleted: boolean }> {
	if ((!locals.user && !locals.sessionId) || !ObjectId.isValid(conversationId) || !uuid) {
		error(404, "Sub-agent not found");
	}
	const found = await collections.conversations.findOne(
		{
			_id: new ObjectId(conversationId),
			...ownerCondition(locals),
			messages: {
				$elemMatch: { updates: { $elemMatch: { type: MessageUpdateType.SubAgent, uuid } } },
			},
		},
		{ projection: { _id: 1, deletedSubAgents: 1 } }
	);
	if (!found) error(404, "Sub-agent not found");
	return { _id: found._id, deleted: found.deletedSubAgents?.includes(uuid) ?? false };
}

/**
 * Whether it still has work to do: its transcript is being written, or it is paused on an
 * approval, in a turn that is alive. What a dead or abandoned turn left open is finished.
 */
export async function isSubAgentUnfinished(
	conversationId: ObjectId,
	uuid: string
): Promise<boolean> {
	const open =
		(await collections.subAgentRuns.findOne(
			{ conversationId, toolUuid: uuid, status: { $in: ["waiting", "answered", "running"] } },
			{ projection: { messageId: 1 } }
		)) ??
		(await collections.subAgentTranscripts.findOne(
			{ conversationId, uuid, status: { $in: ["running", "waiting"] } },
			{ projection: { messageId: 1 } }
		));
	return !!open && (await isTurnAlive(conversationId, open.messageId)).alive;
}

async function refuseUnfinished(conversationId: ObjectId, uuid: string): Promise<void> {
	if (await isSubAgentUnfinished(conversationId, uuid)) {
		error(409, "This sub-agent has not finished");
	}
}

/**
 * Mark it archived or bring it back. The caller has checked that the chat is the user's, that the
 * sub-agent is one of its own and, to archive it, that it has finished.
 */
export async function markSubAgentArchived(
	conversationId: ObjectId,
	uuid: string,
	archived: boolean
): Promise<void> {
	await collections.conversations.updateOne(
		{ _id: conversationId },
		archived ? { $addToSet: { archivedSubAgents: uuid } } : { $pull: { archivedSubAgents: uuid } }
	);
}

/** Delete a finished sub-agent's transcript and mark it deleted. Same checks left to the caller. */
export async function eraseSubAgent(conversationId: ObjectId, uuid: string): Promise<void> {
	// The content first: if that fails the row is still there to delete again.
	await collections.subAgentTranscripts.deleteOne({ conversationId, uuid });
	// A finished pause keeps the thread it had for up to a week.
	await collections.subAgentRuns.deleteMany({ conversationId, toolUuid: uuid });
	await collections.conversations.updateOne(
		{ _id: conversationId },
		{ $addToSet: { deletedSubAgents: uuid }, $pull: { archivedSubAgents: uuid } }
	);
}

export async function setSubAgentArchived(
	locals: App.Locals,
	conversationId: string,
	uuid: string,
	archived: unknown
): Promise<void> {
	if (typeof archived !== "boolean") error(400, "archived must be a boolean");
	const { _id, deleted } = await ownSubAgent(locals, conversationId, uuid);
	if (deleted) error(404, "Sub-agent not found");
	if (archived) await refuseUnfinished(_id, uuid);
	await markSubAgentArchived(_id, uuid, archived);
}

export async function deleteSubAgent(
	locals: App.Locals,
	conversationId: string,
	uuid: string
): Promise<void> {
	const { _id } = await ownSubAgent(locals, conversationId, uuid);
	await refuseUnfinished(_id, uuid);
	await eraseSubAgent(_id, uuid);
}
