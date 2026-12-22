/**
 * What the assistant may write to a user's knowledge bases from a chat (ADR 0137 amendment).
 *
 * **Which bases.** Only a base that is attached to the chat or linked to its project, and that
 * the person running the turn **owns**: a base changes only for its owner (`reachableStore(..,
 * "owner")`, the rule the page's upload obeys), so a base reached through a share is read-only and
 * is named as such, never written. A project's own space is not a base here (it has its own
 * writer, `projectFiles.ts`), and nothing is created: no new base, no unattached base.
 *
 * **How.** The page's own path: the bytes are stored (`storeUpload`, which sniffs the type and
 * refuses what the reader cannot read), then attached (`attachFile`: the same reader, the same
 * 20 MB limit, the same refusal of a second copy of the same bytes, and the reading and embedding
 * billed to the owner's token). The row records `assistantAdded`, which is how the assistant knows
 * a file is its own to replace.
 *
 * **Who removes.** The base's own rule: its owner. Since only the owner is ever written as, that
 * is also the member whose chat it was.
 */
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { withoutMemoryBases } from "#lib/server/knowledge/memoryBases.ts";
import {
	attachFile,
	deleteDocument,
	KnowledgeError,
	mayReach,
	MAX_UPLOAD_BYTES,
	storeUpload,
	ownedBy,
	ownerCaller,
	type Caller,
} from "#lib/server/knowledge/service.ts";
import type { KnowledgeDocument, VectorStore } from "#lib/types/VectorStore.ts";

/** A refusal the assistant can read and act on. */
export class KnowledgeFileError extends Error {
	constructor(
		message: string,
		readonly status: number = 400
	) {
		super(message);
	}
}

/** The file is already in the base: carries the existing row so a caller can say which. */
export class DuplicateKnowledgeFileError extends KnowledgeFileError {
	constructor(
		message: string,
		readonly existing: KnowledgeDocument
	) {
		super(message, 409);
	}
}

export interface KnowledgeTarget {
	id: string;
	name: string;
}

export interface WriteTargets {
	/** Bases this person owns, attached to the chat or linked to its project. */
	writable: KnowledgeTarget[];
	/** Bases they can read but do not own: named so a refusal can say why. */
	readOnly: KnowledgeTarget[];
}

/**
 * The bases this chat can write to, from the chat's own attached bases and its project's linked
 * ones. Never throws: this runs on the generation path, and a failure means "no targets".
 */
export async function knowledgeWriteTargets(input: {
	conversationBaseIds?: string[];
	projectBaseIds?: string[];
	caller: Caller;
}): Promise<WriteTargets> {
	const none: WriteTargets = { writable: [], readOnly: [] };
	try {
		const wanted = [
			...new Set([...(input.conversationBaseIds ?? []), ...(input.projectBaseIds ?? [])]),
		].filter((id) => /^[0-9a-f]{24}$/.test(id));
		if (wanted.length === 0) return none;
		const ids = await withoutMemoryBases(wanted);
		const rows = await collections.vectorStores
			.find({ _id: { $in: ids.map((id) => new ObjectId(id)) } })
			.toArray();
		const byId = new Map(rows.map((row) => [row._id.toString(), row]));
		const result: WriteTargets = { writable: [], readOnly: [] };
		for (const id of ids) {
			const base = byId.get(id);
			if (!base) continue;
			const target = { id, name: base.name };
			if (ownedBy(base.ownerId, input.caller)) result.writable.push(target);
			else if (mayReach(base, input.caller)) result.readOnly.push(target);
		}
		return result;
	} catch {
		return none;
	}
}

/** The documents of a base, oldest first. */
export async function listBaseRows(storeId: ObjectId): Promise<KnowledgeDocument[]> {
	return collections.knowledgeDocuments.find({ storeId }).sort({ createdAt: 1, _id: 1 }).toArray();
}

/**
 * Add one file to a base its owner chose. Returns the row as it is when the call answers
 * (`pending`: the reading and the embedding go on behind it). A file whose bytes are already in
 * the base is a `DuplicateKnowledgeFileError` carrying the existing row.
 */
export async function addKnowledgeFile(options: {
	base: VectorStore;
	file: File;
	token?: string;
	conversationId?: ObjectId;
}): Promise<KnowledgeDocument> {
	const { base, file } = options;
	if (file.size > MAX_UPLOAD_BYTES) {
		throw new KnowledgeFileError(
			`${file.name} is larger than ${Math.floor(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
			413
		);
	}
	const bytes = Buffer.from(await file.arrayBuffer());
	const caller = await ownerCaller(base.ownerId);
	const before = new Set(
		(
			await collections.knowledgeDocuments
				.find({ storeId: base._id }, { projection: { _id: 1 } })
				.toArray()
		).map((row) => row._id.toString())
	);
	try {
		const stored = await storeUpload(
			{ name: file.name, bytes, mime: file.type || "application/octet-stream" },
			base.ownerId
		);
		const document = await attachFile(
			base._id.toString(),
			caller,
			options.token ?? "",
			{ file_id: stored.id, title: file.name },
			{ background: true }
		);
		const row = await collections.knowledgeDocuments.findOne({ _id: new ObjectId(document.id) });
		if (!row) throw new KnowledgeFileError(`${file.name} was removed while it was being stored.`);
		if (before.has(document.id)) {
			// `attachFile` answers with the twin when the same bytes are already in the base.
			throw new DuplicateKnowledgeFileError(
				`${file.name} is already in this knowledge base as "${row.title}".`,
				row
			);
		}
		await collections.knowledgeDocuments.updateOne(
			{ _id: row._id },
			{
				$set: {
					assistantAdded: {
						userId: await writeOwnerKey(base.ownerId),
						...(options.conversationId ? { conversationId: options.conversationId } : {}),
					},
				},
			}
		);
		return { ...row, assistantAdded: { userId: await writeOwnerKey(base.ownerId) } };
	} catch (err) {
		if (err instanceof KnowledgeError) throw new KnowledgeFileError(err.message, err.status);
		throw err;
	}
}

/** Remove one document of a base with its passages and its stored original (the owner's act). */
export async function removeKnowledgeFile(base: VectorStore, documentId: ObjectId): Promise<void> {
	await deleteDocument(base._id.toString(), documentId.toString(), await ownerCaller(base.ownerId));
}

/**
 * The write targets of one chat, for the tool list and for each call: the bases attached to the
 * chat itself and, when the person is still a member of the chat's project, the ones linked to
 * it. `undefined` without a signed-in user or with the knowledge switch off. Asked again at each
 * call, so an attach, a detach or a withdrawn share takes effect at once.
 */
export async function knowledgeWriteFor(
	conversationId: ObjectId,
	locals: App.Locals | undefined
): Promise<{ targets: WriteTargets; resolve: () => Promise<WriteTargets> } | undefined> {
	if (!locals?.user) return undefined;
	const { knowledgeEnabled } = await import("#lib/server/knowledgeEnabled.ts");
	if (!knowledgeEnabled()) return undefined;
	const resolve = async (): Promise<WriteTargets> => {
		try {
			const conv = await collections.conversations.findOne(
				{ _id: conversationId },
				{ projection: { knowledgeBaseIds: 1, projectId: 1 } }
			);
			if (!conv) return { writable: [], readOnly: [] };
			const { projectForFiles } = await import("#lib/server/projects.ts");
			const project = await projectForFiles(conv.projectId, locals);
			const { callerFrom } = await import("#lib/server/knowledge/service.ts");
			return knowledgeWriteTargets({
				conversationBaseIds: conv.knowledgeBaseIds,
				projectBaseIds: project?.knowledgeBaseIds,
				caller: await callerFrom(locals),
			});
		} catch {
			return { writable: [], readOnly: [] };
		}
	};
	const targets = await resolve();
	return targets.writable.length > 0 ? { targets, resolve } : undefined;
}
