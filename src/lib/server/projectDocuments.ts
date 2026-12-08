/**
 * The legacy half of a project's context documents (ADR 0137 folded them into
 * the project space as pinned files; see `projectFiles.ts` and
 * `projectFilesMigration.ts`).
 *
 * Until a project's rows have been migrated they are still the project's
 * context: the pinned block reads them beside the space's pinned files, so a
 * project mid-migration answers with everything it had. Nothing writes this
 * collection any more. What stays here is what reading, migrating and deleting
 * those rows needs, and the erasure and orphan-sweep rules for them (a
 * `project:<id>` key shape the sweep must keep recognising).
 *
 * **Content is owner-keyed to the project**: `project:<id>`, with the
 * document's row id as the `messageId` tag in the chat's GridFS bucket, so
 * deleting one document or a whole project is a delete-by-tag.
 */

import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import type { ProjectDocument } from "$lib/types/ProjectDocument";
import { deleteAttachments, deleteAttachmentsForMessage } from "$lib/server/files/attachmentStore";

export const DELETED_UPLOADER = "deleted user";

/** Why a project at its limit says no: the same sentence the page warns with. */
export const LARGE_CONTEXT_WARNING =
	"Large context makes every message in this project slower and more expensive.";

export function projectOwnerKey(projectId: ObjectId | string): string {
	return `project:${projectId.toString()}`;
}

/** `project:<24 hex>` -> the id, for the orphan sweep. */
export function parseProjectOwnerKey(key: string): string | null {
	return /^project:([0-9a-f]{24})$/.exec(key)?.[1] ?? null;
}

export async function listProjectDocuments(projectId: ObjectId): Promise<ProjectDocument[]> {
	return collections.projectDocuments.find({ projectId }).sort({ createdAt: 1, _id: 1 }).toArray();
}

/** The extracted text of one stored document; empty when there is none. */
export async function readExtractedText(doc: ProjectDocument): Promise<string> {
	if (!doc.extractedSha) return "";
	const file = await collections.blobStore.findOne("files", {
		"metadata.conversation": projectOwnerKey(doc.projectId),
		"metadata.messageId": doc._id.toString(),
		"metadata.extractedFrom": doc.sha,
	});
	if (!file) return "";
	return (await collections.blobStore.read("files", file.id)).toString("utf-8");
}

/** The stored original of one legacy document, when it is still there. */
export async function readOriginal(doc: ProjectDocument): Promise<Buffer | undefined> {
	const file = await collections.blobStore.findOne("files", {
		"metadata.conversation": projectOwnerKey(doc.projectId),
		"metadata.messageId": doc._id.toString(),
		"metadata.sha": doc.sha,
		"metadata.extractedFrom": { $exists: false },
	});
	if (!file) return undefined;
	return collections.blobStore.read("files", file.id);
}

/** Remove one legacy row and its stored entries (once its content is in the space). */
export async function deleteLegacyDocument(doc: ProjectDocument): Promise<void> {
	await collections.projectDocuments.deleteOne({ _id: doc._id });
	await deleteAttachmentsForMessage(projectOwnerKey(doc.projectId), doc._id.toString());
}

/** Everything a project still holds here, for the project's own deletion. */
export async function deleteProjectDocuments(projectId: ObjectId): Promise<number> {
	const { deletedCount } = await collections.projectDocuments.deleteMany({ projectId });
	await deleteAttachments(projectOwnerKey(projectId));
	return deletedCount;
}
