/**
 * A project's files: the documents members add to the project's own searchable
 * space (ADR 0137, "Project files"). Read `#lib/types/ProjectFile.ts` for what the
 * page is given and `#lib/types/VectorStore.ts` (`KnowledgeDocument.projectFile`)
 * for how a file is stored; this is the machinery.
 *
 * **One list, two ways of reaching a prompt.** A file is indexed and searched
 * by default, like any knowledge document. *Pinning* it also sends its full
 * text in every prompt of the project (`buildPinnedFilesBlock`), under the
 * budget that used to bound the context documents this replaced
 * (`PROJECT_DOCUMENTS_MAX_CHARS`). The text is the document's own `text`, kept
 * from the one extraction, so pinning needs no second store and no second
 * extraction, and works from the moment the file is read — a file whose
 * embedding failed is still pinnable.
 *
 * **The reader is the pipeline's.** A file goes through the knowledge
 * pipeline's own checks and reader (`storeUpload`, `startIngest`): the same
 * sniffing, extractor, failure reasons and 20 MB cap as a base's upload. The
 * row is the response; reading and embedding finish behind it and land on the
 * row, where the page polls for them.
 *
 * **Whose it is.** The space belongs to the project and is written as the
 * project's owner whoever adds a file (`ensureProjectSpace`). The row keeps
 * who added it: that member and the owner may remove or pin it; nobody else.
 * Everyone who can see the project can add, as for notes.
 *
 * **Billing** follows past chats: the reading and the embeddings are billed to
 * the member who adds the file (their token), and a member who is not granted
 * a model the owner chose for the index cannot add (409), so one member's
 * upload never fails the owner's index.
 */

import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import {
	hasOwnerKey,
	ownerIdentity,
	ownerKeysFor,
	usersByOwnerKey,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { Project } from "#lib/types/Project.ts";
import type { KnowledgeDocument } from "#lib/types/VectorStore.ts";
import type { ProjectFilesPage, ProjectFileView } from "#lib/types/ProjectFile.ts";
import type { User } from "#lib/types/User.ts";
import { logger } from "#lib/server/logger.ts";
import {
	PROJECT_DOCUMENTS_MAX_CHARS,
	PROJECT_FILES_MAX_COUNT,
	PROJECT_FILE_MAX_MB,
} from "#lib/types/Memory.ts";
import { asOwner, ensureProjectSpace } from "#lib/server/projects.ts";
import { DELETED_UPLOADER, LARGE_CONTEXT_WARNING } from "#lib/server/projectDocuments.ts";
import { indexErrorForUser } from "#lib/server/knowledge/indexError.ts";

export class ProjectFileError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 503 = 400,
		/** A full quota rather than one file too large: `/api/v3` answers them differently. */
		readonly full = false
	) {
		super(message);
	}
}

/** The file is already there: carries the existing row so a caller can say which. */
export class DuplicateProjectFileError extends ProjectFileError {
	constructor(
		message: string,
		readonly existing: KnowledgeDocument
	) {
		super(message, 409);
	}
}

/** Prefix of the handle a migrated context document is stored under in the space. */
export const LEGACY_SOURCE_PREFIX = "legacy-document:";

const isFile = { projectFile: { $exists: true } } as const;

function validSpace(project: Pick<Project, "memoryBaseId">): ObjectId | undefined {
	const id = project.memoryBaseId;
	return id && ObjectId.isValid(id) ? new ObjectId(id) : undefined;
}

/** The project's files, oldest first. Empty while the project has no space yet. */
export async function listProjectFileRows(
	project: Pick<Project, "memoryBaseId">
): Promise<KnowledgeDocument[]> {
	const storeId = validSpace(project);
	if (!storeId) return [];
	return collections.knowledgeDocuments
		.find({ storeId, ...isFile })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
}

/** Whether the user with these owner keys (`ownerKeysFor`) may remove or pin this file: its uploader, or the project's owner. */
export function mayManageFile(
	row: Pick<KnowledgeDocument, "projectFile">,
	userKeys: readonly OwnerKey[],
	owned: boolean
): boolean {
	return owned || hasOwnerKey(userKeys, row.projectFile?.addedByUserId);
}

/** Characters the pinned files put in every prompt. */
export function pinnedChars(rows: KnowledgeDocument[]): number {
	return rows.reduce(
		(sum, row) => sum + (row.projectFile?.pinned && row.text ? row.text.length : 0),
		0
	);
}

function overBudget(total: number, adding: number): ProjectFileError {
	const max = PROJECT_DOCUMENTS_MAX_CHARS.toLocaleString("en-US");
	return new ProjectFileError(
		`Pinning this file would bring the pinned files to ${(total + adding).toLocaleString("en-US")} characters, past the ${max} limit. ${LARGE_CONTEXT_WARNING} Unpin a file first.`,
		413,
		true
	);
}

/** The page's rows: who added each, and "deleted user" when that account is gone. */
export async function projectFileViews(
	rows: KnowledgeDocument[],
	viewerId: User["_id"],
	owned: boolean
): Promise<ProjectFileView[]> {
	const users = await usersByOwnerKey(
		rows.flatMap((row) => (row.projectFile ? [row.projectFile.addedByUserId] : []))
	);
	const viewerKeys = await ownerKeysFor(viewerId);
	return rows.flatMap((row): ProjectFileView[] => {
		const info = row.projectFile;
		if (!info) return [];
		const uploader = users.get(ownerIdentity(info.addedByUserId));
		const mine = hasOwnerKey(viewerKeys, info.addedByUserId);
		return [
			{
				id: row._id.toString(),
				name: row.title || row.filename || "file",
				mime: info.mime ?? "",
				bytes: info.bytes,
				chars: row.text?.length ?? row.chars,
				status: row.status,
				error: row.status === "failed" ? (indexErrorForUser(row.error) ?? null) : null,
				hasText: typeof row.text === "string" && row.text.length > 0,
				pinned: info.pinned,
				origin: info.origin,
				// The chat an assistant-written file came from, for the member whose chat it was.
				...(info.origin === "assistant" && info.conversationId && mine
					? { chatId: info.conversationId.toString() }
					: {}),
				addedBy: uploader ? uploader.name || uploader.username || "a member" : DELETED_UPLOADER,
				mine,
				canManage: mayManageFile(row, viewerKeys, owned),
				createdAt: row.createdAt.toISOString(),
			},
		];
	});
}

/** The list the page shows, with the pinned total and the quota. */
export async function projectFilesPage(
	project: Project,
	viewerId: User["_id"],
	owned: boolean
): Promise<ProjectFilesPage> {
	const rows = await listProjectFileRows(project);
	return {
		documents: await projectFileViews(rows, viewerId, owned),
		usedChars: pinnedChars(rows),
		count: rows.length,
		maxFiles: PROJECT_FILES_MAX_COUNT,
		maxFileMb: PROJECT_FILE_MAX_MB,
	};
}

async function reread(project: Project): Promise<Project> {
	return (await collections.projects.findOne({ _id: project._id })) ?? project;
}

/**
 * The project as its file list is read: unmigrated context documents folded into its space first,
 * and files waiting for a token started with the caller's.
 */
export async function openProjectFiles(project: Project, token?: string): Promise<Project> {
	const { migrateProjectDocuments } = await import("#lib/server/projectFilesMigration.ts");
	const current = (await migrateProjectDocuments(project).catch(() => 0))
		? await reread(project)
		: project;
	void kickDeferredIndexing(current, token).catch((err) =>
		logger.warn({ err }, "project_deferred_indexing_failed")
	);
	return current;
}

/** Add one uploaded file and answer it with the list's new totals. */
export async function addFileToProject(
	{ project, owned, user }: { project: Project; owned: boolean; user: User },
	file: File,
	token?: string
): Promise<{ document: ProjectFileView; usedChars: number; count: number }> {
	const { migrateProjectDocuments } = await import("#lib/server/projectFilesMigration.ts");
	// Unmigrated context documents first, so the quota and the duplicate check see them.
	await migrateProjectDocuments(project).catch(() => 0);
	const current = await reread(project);
	const row = await addProjectFile({ project: current, file, userId: user._id, token });
	const [document] = await projectFileViews([row], user._id, owned);
	const page = await projectFilesPage(await reread(current), user._id, owned);
	return { document, usedChars: page.usedChars, count: page.count };
}

/**
 * Whether this token may embed into the project's space: false when the owner
 * chose an embedding model for it that the token's holder is not granted.
 */
async function mayEmbedInto(baseId: ObjectId, token: string): Promise<string | null> {
	const base = await collections.vectorStores.findOne(
		{ _id: baseId },
		{ projection: { embeddingModel: 1, embeddingChosen: 1 } }
	);
	if (!base?.embeddingChosen || !base.embeddingModel || !token) return null;
	const { embeddingModelsFor } = await import("#lib/server/knowledge/service.ts");
	const mine = await embeddingModelsFor(token);
	return mine && !mine.includes(base.embeddingModel) ? base.embeddingModel : null;
}

/**
 * Add one file to a project. The caller has checked that the person may see
 * the project. Returns the row as it is when the call answers (`pending`: the
 * reading and the embedding go on behind it).
 */
export async function addProjectFile(options: {
	project: Project;
	file: File;
	userId: User["_id"];
	token?: string;
	/** Written by the assistant in this conversation (the project-file tools), as `userId`'s. */
	conversationId?: ObjectId;
	/** A file about to be removed in favour of this one: it does not count against the quota. */
	replacing?: KnowledgeDocument;
}): Promise<KnowledgeDocument> {
	const { project, file, userId } = options;
	const token = options.token ?? "";
	const maxBytes = PROJECT_FILE_MAX_MB * 1024 * 1024;
	if (file.size > maxBytes) {
		throw new ProjectFileError(`${file.name} is larger than ${PROJECT_FILE_MAX_MB} MB.`, 413);
	}
	const all = await listProjectFileRows(project);
	const replacingId = options.replacing?._id;
	const existing = replacingId ? all.filter((row) => !row._id.equals(replacingId)) : all;
	if (existing.length >= PROJECT_FILES_MAX_COUNT) {
		throw new ProjectFileError(
			`A project holds at most ${PROJECT_FILES_MAX_COUNT} files. Remove one first.`,
			413,
			true
		);
	}

	const bytes = Buffer.from(await file.arrayBuffer());
	// What the bytes are decides, not the name: text of any extension is read
	// as text, a document is extracted, anything else is refused.
	const { knowledgeUploadMime, refusalMessage } =
		await import("#lib/server/files/knowledgeUpload.ts");
	const mime = await knowledgeUploadMime(bytes, file.name);
	if (!mime) throw new ProjectFileError(`${file.name}: ${refusalMessage(bytes)}`, 415);
	const { documentMime, isExtractableDocument, NO_READER_MESSAGE, resolveExtractorModel } =
		await import("#lib/server/files/extractDocument.ts");
	if (
		isExtractableDocument(documentMime(mime, file.name)) &&
		!(await resolveExtractorModel(token))
	) {
		throw new ProjectFileError(NO_READER_MESSAGE, 503);
	}
	const sha = createHash("sha256").update(bytes).digest("hex");
	const same = all.find((row) => row.projectFile?.sha === sha);
	if (same) {
		throw new DuplicateProjectFileError(
			`${file.name} is already one of this project's files.`,
			same
		);
	}

	const { baseId } = await ensureProjectSpace(project, { token, userId });
	const storeId = new ObjectId(baseId);
	const unavailable = await mayEmbedInto(storeId, token);
	if (unavailable) {
		throw new ProjectFileError(
			`This project's search index uses ${unavailable}, which isn't available to you, so you cannot add files to it. Ask the project's owner.`,
			409
		);
	}

	// The original goes into the chat's file store owned by the project's owner,
	// the identity the space is written as: a re-read or a retry runs as them.
	const { storeUpload, ingestQueue, KnowledgeError } =
		await import("#lib/server/knowledge/service.ts");
	let stored: { id: string };
	try {
		stored = await storeUpload({ name: file.name, bytes, mime }, project.userId);
	} catch (err) {
		if (err instanceof KnowledgeError) {
			throw new ProjectFileError(err.message, err.status === 413 ? 413 : 415);
		}
		throw err;
	}
	const now = new Date();
	const row: KnowledgeDocument = {
		_id: new ObjectId(),
		storeId,
		fileId: new ObjectId(stored.id),
		filename: file.name,
		title: file.name,
		chars: 0,
		chunkCount: 0,
		status: "pending",
		error: "",
		embeddingModel: null,
		indexedAt: null,
		projectFile: {
			addedByUserId: await writeOwnerKey(userId),
			origin: options.conversationId ? "assistant" : "upload",
			...(options.conversationId ? { conversationId: options.conversationId } : {}),
			pinned: false,
			bytes: file.size,
			sha,
			mime,
		},
		createdAt: now,
		updatedAt: now,
	};
	await collections.knowledgeDocuments.insertOne(row);
	ingestQueue.start(row._id, token);
	return row;
}

async function fileRow(project: Project, id: string): Promise<KnowledgeDocument> {
	const storeId = validSpace(project);
	if (!storeId || !ObjectId.isValid(id)) throw new ProjectFileError("No such file.", 404);
	const row = await collections.knowledgeDocuments.findOne({
		_id: new ObjectId(id),
		storeId,
		...isFile,
	});
	if (!row) throw new ProjectFileError("No such file.", 404);
	return row;
}

const NOT_YOURS = "Only the person who added a file, or the project's owner, can pin or remove it.";

/** Pin or unpin one file. Pinning needs its text read, and room under the pin budget. */
export async function setFilePinned(options: {
	project: Project;
	id: string;
	pinned: boolean;
	userId: User["_id"];
	owned: boolean;
}): Promise<KnowledgeDocument> {
	const { project, pinned, userId, owned } = options;
	const row = await fileRow(project, options.id);
	if (!mayManageFile(row, await ownerKeysFor(userId), owned))
		throw new ProjectFileError(NOT_YOURS, 403);
	if (row.projectFile?.pinned === pinned) return row;
	if (pinned) {
		if (!row.text) {
			throw new ProjectFileError(
				row.status === "failed"
					? "This file has no readable text, so there is nothing to pin."
					: "This file is still being read. Pin it once it is ready.",
				409
			);
		}
		const used = pinnedChars(await listProjectFileRows(project));
		if (used + row.text.length > PROJECT_DOCUMENTS_MAX_CHARS)
			throw overBudget(used, row.text.length);
	}
	await collections.knowledgeDocuments.updateOne(
		{ _id: row._id },
		{ $set: { "projectFile.pinned": pinned, updatedAt: new Date() } }
	);
	if (pinned) {
		// Two pins that each fit alone can still tip it over together.
		const rows = await listProjectFileRows(project);
		if (pinnedChars(rows) > PROJECT_DOCUMENTS_MAX_CHARS) {
			await collections.knowledgeDocuments.updateOne(
				{ _id: row._id },
				{ $set: { "projectFile.pinned": false } }
			);
			throw overBudget(pinnedChars(rows) - (row.text?.length ?? 0), row.text?.length ?? 0);
		}
	}
	return (await collections.knowledgeDocuments.findOne({ _id: row._id })) ?? row;
}

/** Remove one file with its passages, its stored original and its text. */
export async function removeProjectFile(options: {
	project: Project;
	id: string;
	userId: User["_id"];
	owned: boolean;
}): Promise<void> {
	const { project, userId, owned } = options;
	const row = await fileRow(project, options.id);
	if (!mayManageFile(row, await ownerKeysFor(userId), owned))
		throw new ProjectFileError(NOT_YOURS, 403);
	const { deleteDocument } = await import("#lib/server/knowledge/service.ts");
	await deleteDocument(row.storeId.toString(), row._id.toString(), await asOwner(project.userId));
}

/** Index a file that failed again (the same claim and queue as a base's Retry). */
export async function retryProjectFile(options: {
	project: Project;
	id: string;
	userId: User["_id"];
	owned: boolean;
	token: string;
}): Promise<KnowledgeDocument> {
	const { project, userId, owned } = options;
	const row = await fileRow(project, options.id);
	if (!mayManageFile(row, await ownerKeysFor(userId), owned))
		throw new ProjectFileError(NOT_YOURS, 403);
	const { retryDocument } = await import("#lib/server/knowledge/service.ts");
	await retryDocument(
		row.storeId.toString(),
		row._id.toString(),
		await asOwner(project.userId),
		options.token
	);
	return (await collections.knowledgeDocuments.findOne({ _id: row._id })) ?? row;
}

/**
 * Start the indexing of files that were waiting for a token (migrated context
 * documents), with the token of a member who is here now. Not awaited by
 * callers; a file this token cannot embed (a model the owner chose that its
 * holder is not granted) is left for someone who can. Idempotent: a row is
 * claimed once.
 */
export async function kickDeferredIndexing(
	project: Pick<Project, "memoryBaseId">,
	token: string | undefined
): Promise<number> {
	const storeId = validSpace(project);
	if (!storeId || !token) return 0;
	const waiting = await collections.knowledgeDocuments
		.find({ storeId, indexDeferred: true }, { projection: { _id: 1 } })
		.limit(100)
		.toArray();
	if (waiting.length === 0) return 0;
	if (await mayEmbedInto(storeId, token)) return 0;
	const { ingestQueue } = await import("#lib/server/knowledge/service.ts");
	let started = 0;
	for (const doc of waiting) {
		const claimed = await collections.knowledgeDocuments.updateOne(
			{ _id: doc._id, indexDeferred: true },
			{ $unset: { indexDeferred: "" }, $set: { updatedAt: new Date() } }
		);
		if (claimed.modifiedCount === 1) {
			ingestQueue.start(doc._id, token);
			started++;
		}
	}
	return started;
}

/**
 * The "Pinned project files" block for one project's chats, or `undefined`.
 *
 * Every pinned file with text, in full, each under its own name, oldest first.
 * A file not read (or failed) contributes nothing: the page says why, and a
 * line in the prompt about a file the model never saw would only invite it to
 * guess. The budget is enforced when a file is pinned, so nothing here
 * truncates. Context documents not yet migrated count too (a project
 * mid-migration answers with everything it had), except the ones whose
 * migrated copy is already there.
 */
export async function buildPinnedFilesBlock(projectId: ObjectId): Promise<string | undefined> {
	const project = await collections.projects.findOne(
		{ _id: projectId },
		{ projection: { memoryBaseId: 1 } }
	);
	const sections: string[] = [];
	const storeId = project ? validSpace(project) : undefined;
	if (storeId) {
		const rows = await collections.knowledgeDocuments
			.find({ storeId, "projectFile.pinned": true, text: { $type: "string" } })
			.sort({ createdAt: 1, _id: 1 })
			.toArray();
		for (const row of rows) {
			const text = (row.text ?? "").trim();
			if (text) sections.push(`## ${row.title || row.filename || "file"}\n${text}`);
		}
	}
	const { listProjectDocuments, readExtractedText } =
		await import("#lib/server/projectDocuments.ts");
	const legacy = (await listProjectDocuments(projectId)).filter(
		(doc) => doc.status === "ready" && doc.extractedSha
	);
	if (legacy.length > 0) {
		const migrated = storeId
			? new Set(
					(
						await collections.knowledgeDocuments
							.find(
								{
									storeId,
									sourceRef: { $in: legacy.map((doc) => `${LEGACY_SOURCE_PREFIX}${doc._id}`) },
								},
								{ projection: { sourceRef: 1 } }
							)
							.toArray()
					).map((row) => row.sourceRef)
				)
			: new Set<string | undefined>();
		for (const doc of legacy) {
			if (migrated.has(`${LEGACY_SOURCE_PREFIX}${doc._id}`)) continue;
			const text = (await readExtractedText(doc)).trim();
			if (text) sections.push(`## ${doc.name}\n${text}`);
		}
	}
	if (sections.length === 0) return undefined;
	return (
		"Pinned project files: files the members of this project pinned, given here in full " +
		"and carried into every conversation in it. Use them where they are relevant, say which " +
		`one you used, and ignore them where they are not.\n\n${sections.join("\n\n")}`
	);
}
