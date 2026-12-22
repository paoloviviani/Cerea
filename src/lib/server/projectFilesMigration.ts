/**
 * Moving a project's context documents into its space as pinned files
 * (ADR 0137). Idempotent, resumable, and quiet about content: the log names
 * projects, documents and outcomes, never text or file names.
 *
 * **Nothing is lost, and the order says why.** For each legacy row the
 * migrated document is written first (the extracted text kept as it is, a
 * copy of the stored original kept as the document's file, the row's
 * uploader and date kept), and only then is the legacy row and its stored
 * entries deleted. A crash between the two leaves both; the next run finds
 * the migrated copy by its handle (`legacy-document:<row id>`, unique per
 * space) and only finishes the delete. A project mid-migration answers: the
 * pinned block reads the legacy rows that have no migrated copy yet
 * (`buildPinnedFilesBlock`), so the text is in the prompt from the first
 * minute either way.
 *
 * **Pinned, because they were in full.** A readable legacy document becomes
 * a pinned file, so the prompt of a project does not change. Its embeddings are
 * made in the background by a member who is signed in and asking
 * (`indexDeferred`, `kickDeferredIndexing`): a restart holds no credential, and
 * a failed embedding leaves the file pinned and readable, only unsearchable,
 * with the reason on its row. A legacy document that could not be read stays a
 * failed row with its reason and its original, which Retry reads again.
 *
 * **Past chats need nothing.** The past-chats base *is* the space: transcripts
 * stay where they are, now one document kind among others.
 */

import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type { Project } from "#lib/types/Project.ts";
import type { ProjectDocument } from "#lib/types/ProjectDocument.ts";
import type { KnowledgeDocument } from "#lib/types/VectorStore.ts";
import { ensureProjectSpace } from "#lib/server/projects.ts";
import {
	deleteLegacyDocument,
	deleteProjectDocuments,
	listProjectDocuments,
	readExtractedText,
	readOriginal,
} from "#lib/server/projectDocuments.ts";
import { LEGACY_SOURCE_PREFIX } from "#lib/server/projectFiles.ts";

const LEGACY_UNREADABLE =
	"The text of this file could not be found. Read it again, or remove it and add it once more.";

/** What one legacy row becomes in the space, and the copy of its original. */
async function migrateOne(
	project: Project,
	storeId: ObjectId,
	row: ProjectDocument
): Promise<"migrated" | "kept-existing"> {
	const sourceRef = `${LEGACY_SOURCE_PREFIX}${row._id.toString()}`;
	const present = await collections.knowledgeDocuments.findOne(
		{ storeId, sourceRef },
		{ projection: { _id: 1 } }
	);
	if (present) {
		await deleteLegacyDocument(row);
		return "kept-existing";
	}

	const text = row.status === "ready" && row.extractedSha ? await readExtractedText(row) : "";
	const readable = text.trim().length > 0;
	// The original, so Retry and "read again" still have a file to work from;
	// without it the extracted text stands in (Markdown), so nothing is lost.
	const original = await readOriginal(row);
	const bytes = original ?? (readable ? Buffer.from(text, "utf-8") : undefined);
	let fileId: ObjectId | undefined;
	if (bytes) {
		fileId = new ObjectId();
		await collections.blobStore.put(
			"files",
			{
				id: fileId,
				filename: row.name,
				metadata: {
					mime: original ? row.mime : "text/markdown",
					owner: (await writeOwnerKey(project.userId)).toString(),
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
			},
			bytes
		);
	}

	const now = new Date();
	const failed = !readable;
	const doc: KnowledgeDocument = {
		_id: new ObjectId(),
		storeId,
		...(fileId ? { fileId } : {}),
		filename: row.name,
		title: row.name,
		sourceRef,
		...(readable ? { text } : {}),
		chars: readable ? text.length : 0,
		chunkCount: 0,
		status: failed ? "failed" : "pending",
		error: failed ? (row.failure?.reason ?? LEGACY_UNREADABLE) : "",
		embeddingModel: null,
		indexedAt: null,
		...(failed ? {} : { indexDeferred: true }),
		projectFile: {
			addedByUserId: await writeOwnerKey(row.addedByUserId),
			origin: "migrated",
			pinned: readable,
			bytes: row.bytes,
			sha: row.sha,
			mime: row.mime,
		},
		createdAt: row.createdAt,
		updatedAt: now,
	};
	try {
		await collections.knowledgeDocuments.insertOne(doc);
	} catch (err) {
		// Another request migrated this row a moment ago (the unique handle):
		// its copy stands, ours is dropped.
		if (fileId) await collections.blobStore.delete("files", fileId).catch(() => undefined);
		if ((err as { code?: number }).code !== 11000) throw err;
		await deleteLegacyDocument(row);
		return "kept-existing";
	}
	await deleteLegacyDocument(row);
	logger.info(
		{ project: project._id.toString(), document: doc._id.toString(), pinned: readable },
		"project_document_migrated"
	);
	return "migrated";
}

/**
 * Migrate whatever context documents one project still has. Cheap when there
 * are none (one query), so it is safe to call from a request. A row that fails
 * is logged and left for the next run; the project's other rows go on.
 */
export async function migrateProjectDocuments(project: Project): Promise<number> {
	const rows = await listProjectDocuments(project._id);
	if (rows.length === 0) return 0;
	const { baseId } = await ensureProjectSpace(project);
	// The space may have been made by this very call: use the project's own row.
	const storeId = new ObjectId(baseId);
	let migrated = 0;
	for (const row of rows) {
		try {
			if ((await migrateOne(project, storeId, row)) === "migrated") migrated++;
		} catch (err) {
			logger.warn(
				{ err, project: project._id.toString(), document: row._id.toString() },
				"project_document_migration_failed: left for the next run"
			);
		}
	}
	return migrated;
}

/**
 * Every project's context documents, at boot (the migration routine). Rows
 * whose project is gone are deleted with their stored entries. Never throws for
 * one project's trouble: the request-time call picks it up later.
 */
export async function migrateAllProjectDocuments(): Promise<{
	projects: number;
	documents: number;
}> {
	const ids = await collections.projectDocuments.distinct("projectId");
	let documents = 0;
	for (const projectId of ids) {
		try {
			const project = await collections.projects.findOne({ _id: projectId });
			if (!project) {
				const removed = await deleteProjectDocuments(projectId);
				logger.info(
					{ project: projectId.toString(), removed },
					"project_document_orphans_removed: the project no longer exists"
				);
				continue;
			}
			documents += await migrateProjectDocuments(project);
		} catch (err) {
			logger.warn(
				{ err, project: projectId.toString() },
				"project_document_migration_failed: left for the next run"
			);
		}
	}
	return { projects: ids.length, documents };
}
