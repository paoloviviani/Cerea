/**
 * Creating, changing, deleting and sharing a project: what `/api/v2/projects` and `/api/v3/projects`
 * both do. The caller has checked who may (`projectAccess`, `owned`) and the shape of the input.
 */

import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ringChats, ringChatsOfRow } from "#lib/server/bus/channels.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { removeLateSubChats } from "#lib/server/subChats/remove.ts";
import { collections } from "#lib/server/database.ts";
import { deletingChats, type DeletingChats } from "#lib/server/code/sessionRemovals.ts";
import { hasOwnerKey, ownerKeysFor, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { deleteDerived } from "#lib/server/knowledge/deleteDerived.ts";
import { rejectMemoryBases } from "#lib/server/knowledge/memoryBases.ts";
import { validateEmbeddingChoice } from "#lib/server/knowledge/service.ts";
import { logger } from "#lib/server/logger.ts";
import { deleteProjectDocuments } from "#lib/server/projectDocuments.ts";
import { assertOwnerCanReadLinks } from "#lib/server/projects.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Project, ProjectShare } from "#lib/types/Project.ts";
import type { User } from "#lib/types/User.ts";

export interface NewProject {
	name: string;
	description: string;
	instructions: string;
	knowledgeBaseIds: string[];
	indexPastChats: boolean;
	pastChatsEmbeddingModel: string;
	retrievalLimit: number;
	defaultWebSearch?: boolean;
}

export type ProjectChanges = Partial<Omit<NewProject, "pastChatsEmbeddingModel">>;

/** A `KnowledgeError` is thrown for an embedding model the user may not use. */
export async function createProject(
	locals: App.Locals,
	userId: User["_id"],
	data: NewProject
): Promise<Project> {
	await rejectMemoryBases(data.knowledgeBaseIds);
	await assertOwnerCanReadLinks(data.knowledgeBaseIds, locals);
	const pastChatsEmbeddingModel =
		data.indexPastChats && data.pastChatsEmbeddingModel
			? await validateEmbeddingChoice(data.pastChatsEmbeddingModel, locals.token)
			: "";
	const now = new Date();
	const project: Project = {
		_id: new ObjectId(),
		userId: await writeOwnerKey(userId),
		name: data.name,
		description: data.description,
		instructions: data.instructions,
		knowledgeBaseIds: data.knowledgeBaseIds,
		indexPastChats: data.indexPastChats,
		...(pastChatsEmbeddingModel ? { pastChatsEmbeddingModel } : {}),
		retrievalLimit: data.retrievalLimit,
		...(data.defaultWebSearch !== undefined ? { defaultWebSearch: data.defaultWebSearch } : {}),
		shares: [],
		createdAt: now,
		updatedAt: now,
	};
	await collections.projects.insertOne(project);
	return project;
}

async function reread(id: ObjectId): Promise<Project> {
	const project = await collections.projects.findOne({ _id: id });
	if (!project) error(404, "No such project.");
	return project;
}

/** Writes only the fields given. */
export async function updateProject(
	locals: App.Locals,
	project: Project,
	data: ProjectChanges
): Promise<Project> {
	if (data.knowledgeBaseIds) {
		await rejectMemoryBases(data.knowledgeBaseIds);
		await assertOwnerCanReadLinks(data.knowledgeBaseIds, locals, project.knowledgeBaseIds);
	}
	await collections.projects.updateOne(
		{ _id: project._id },
		{ $set: { ...data, updatedAt: new Date() } }
	);
	return reread(project._id);
}

export async function deleteProject(
	locals: App.Locals,
	project: Project,
	keepChats: boolean,
	sessions: DeletingChats = {}
): Promise<void> {
	// Chats first, then the memory, then notes and documents, and the project
	// row last: a failure midway leaves a project that still exists, never one
	// pointing at deleted things.
	const rows = await collections.conversations
		.find({ projectId: project._id })
		.project<Pick<Conversation, "_id" | "userId" | "sessionId">>({
			_id: 1,
			userId: 1,
			sessionId: 1,
		})
		.toArray();
	// Only the owner's own chats are the owner's to delete. A member's chat in a
	// shared project is theirs: it is detached and goes back to their list.
	const ownerKeys = await ownerKeysFor(project.userId);
	const ownedIds = keepChats
		? []
		: rows.filter((row) => hasOwnerKey(ownerKeys, row.userId)).map((row) => row._id);
	const owned = new Set(ownedIds.map(String));
	const detachIds = rows.map((row) => row._id).filter((id) => !owned.has(String(id)));

	if (ownedIds.length > 0) {
		await deletingChats(
			locals,
			ownedIds.map((id) => new ObjectId(id)),
			sessions,
			() => collections.conversations.deleteMany({ _id: { $in: ownedIds } })
		);
		await deleteConversationStorage(ownedIds);
		// Those of the sub-chats that were already there are among `ownedIds`.
		await removeLateSubChats(
			locals,
			rows.filter((row) => owned.has(String(row._id))),
			sessions
		);
		ringChats(locals);
	}
	if (detachIds.length > 0) {
		await collections.conversations.updateMany(
			{ _id: { $in: detachIds } },
			{ $unset: { projectId: "" } }
		);
		// A sub-chat started since the read above leaves with its parent.
		await collections.conversations.updateMany(
			{ parentConversationId: { $in: detachIds } },
			{ $unset: { projectId: "" } }
		);
		for (const row of rows) if (!owned.has(String(row._id))) ringChatsOfRow(row);
		// A chat no longer in the project must stop surfacing in its retrieval
		// (`conversationStorage.ts`'s note on moving a conversation out).
		for (const conversationId of detachIds) {
			await deleteDerived({ conversationId }).catch((err) =>
				logger.warn({ err, conversationId }, "project_delete_transcript_cleanup_failed")
			);
		}
	}

	// The past-chats base is always deleted, but only when the project's owner
	// owns it: one made by a member before the base belonged to the project is
	// theirs, and is left alone. Attached knowledge bases are never touched.
	const memoryId = project.memoryBaseId;
	if (memoryId && ObjectId.isValid(memoryId)) {
		const base = await collections.vectorStores.findOne({ _id: new ObjectId(memoryId) });
		if (base && hasOwnerKey(ownerKeys, base.ownerId)) {
			await deleteDerived({ storeIds: base._id, dropStores: true });
		}
	}
	// Its notes and context documents (rows and stored files) are the
	// project's and go with it: no screen would list them otherwise.
	await collections.projectMemories.deleteMany({ projectId: project._id });
	await deleteProjectDocuments(project._id);
	await collections.projects.deleteOne({ _id: project._id });
}

export async function addProjectShare(project: Project, share: ProjectShare): Promise<Project> {
	const principal = share.kind === "user" ? share.email : share.name;
	const already = project.shares.some(
		(existing) =>
			existing.kind === share.kind &&
			(existing.kind === "user" ? existing.email : existing.name) === principal
	);
	if (!already) {
		await collections.projects.updateOne(
			{ _id: project._id },
			{ $push: { shares: share }, $set: { updatedAt: new Date() } }
		);
		project.shares.push(share);
	}
	return project;
}

export async function removeProjectShare(
	project: Project,
	kind: "user" | "group",
	principal: string
): Promise<Project> {
	// Written as a branch rather than one object with a computed `kind`, because
	// the two share shapes are a discriminated union: a single object widens
	// `kind` to `string`, which the driver's filter type rejects.
	//
	// `$pull` matches the identifying fields rather than the whole element:
	// `createdAt` is part of the stored object and the client does not have it,
	// so matching on the whole thing would silently remove nothing.
	const pull =
		kind === "user"
			? { shares: { kind: "user" as const, email: principal.toLowerCase() } }
			: { shares: { kind: "group" as const, name: principal } };
	await collections.projects.updateOne(
		{ _id: project._id },
		{ $pull: pull, $set: { updatedAt: new Date() } }
	);
	return reread(project._id);
}
